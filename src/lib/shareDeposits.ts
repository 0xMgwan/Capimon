import "server-only";
import { formatUnits, type Log } from "viem";
import { publicClient } from "./chain";
import { db, migrate } from "./db";
import { record } from "./ledger";
import { ASSETS, type AssetMeta } from "./assets";
import { b20Abi } from "./abis";
import { treasuryAddress } from "./treasury";
import { finalityOf } from "./stablecoinDeposits";

/**
 * US shares coming into custody from a wallet outside CAPX.
 *
 * The reverse of `withdrawSharesToWallet`. Somebody holding AAPLc in MetaMask
 * transfers it to the CAPX treasury, which is where every custodial US share
 * is held, and the ledger credits the customer it belongs to. Held and owed
 * rise together, so solvency does not move.
 *
 * The rule is the one stablecoin deposits live by: **nothing is credited on
 * the caller's word.** The transaction is read from the chain by its hash,
 * the shares counted are the ones its Transfer logs actually carry, and the
 * hash can fund one customer, once.
 *
 * ## The trap that is particular to shares
 *
 * The treasury receives shares all the time. Every customer buy routes through
 * a pool and ends with the pool transferring tokens to the treasury — a
 * perfectly real Transfer log, to the right address, in the right token. If
 * that counted, anybody could paste a buy's hash and be credited shares
 * another customer paid for.
 *
 * So only a **direct transfer by the holder** counts: the log's sender must be
 * the account that signed the transaction. A pool never signs anything, and a
 * transaction the treasury signed is refused outright. The cost is that a
 * smart-contract wallet, whose transactions are signed by a bundler, cannot
 * deposit this way yet — refused with a reason, never mis-credited.
 *
 * ## Who it belongs to
 *
 * A CAPX customer claiming for themselves must send from a wallet linked to
 * their account by signature. Without that, anybody who saw the hash on a
 * block explorer could claim somebody else's shares. A partner names its own
 * customer, as it does for USDC, and answers for that under its agreement.
 *
 * ## No cost basis
 *
 * CAPX cannot know what was paid for shares bought elsewhere, so the credit
 * carries no price. Replay counts the shares and adds no cost, which shows
 * an honest "unknown" rather than inventing a basis — and a later sale books
 * its whole proceeds as gain until the customer is able to say otherwise.
 *
 * ## Waiting for safe
 *
 * Unlike a small cash deposit there is no early credit. A share credited ahead
 * of its batch reaching Ethereum is a share that can be sold, and the proceeds
 * withdrawn, before a reorg takes the deposit away. A minute or two is the
 * price of never having to claw that back.
 */

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const topicAddress = (topic: string | undefined) =>
  topic ? (`0x${topic.slice(-40)}`).toLowerCase() : "";

export type ShareTransfer = { asset: AssetMeta; from: string; raw: bigint };

/**
 * The US-share transfers in a receipt that count as a deposit.
 *
 * Pure, so the rule above can be tested without a chain: a Transfer of a
 * listed US token, to the treasury, sent by the very account that signed the
 * transaction. Anything else in the receipt — a pool paying out, a fee leg, a
 * different token — is ignored. Amounts of the same token are summed.
 */
export function depositTransfers(input: {
  logs: readonly Pick<Log, "address" | "topics" | "data">[];
  treasury: string;
  signer: string;
  assets?: readonly AssetMeta[];
}): ShareTransfer[] {
  const treasury = input.treasury.toLowerCase();
  const signer = input.signer.toLowerCase();
  const assets = input.assets ?? ASSETS;
  const byToken = new Map(assets.map((a) => [a.token.toLowerCase(), a]));
  const sums = new Map<string, ShareTransfer>();

  if (signer === treasury) return [];

  for (const log of input.logs) {
    const asset = byToken.get(log.address.toLowerCase());
    if (!asset) continue;
    if (log.topics[0] !== TRANSFER_TOPIC) continue;
    const from = topicAddress(log.topics[1]);
    const to = topicAddress(log.topics[2]);
    if (to !== treasury || from !== signer) continue;
    const prev = sums.get(asset.symbol);
    const raw = BigInt(log.data);
    sums.set(asset.symbol, { asset, from, raw: (prev?.raw ?? 0n) + raw });
  }
  return [...sums.values()].filter((t) => t.raw > 0n);
}

export type ShareDepositResult =
  | { ok: true; depositId: string; security: string; ticker: string; qty: number;
      txHash: string; from: string; state: "credited" | "pending";
      waitingFor?: string | null; duplicate?: boolean }
  | { ok: false; code: string; error: string; status: number };

const refuse = (code: string, error: string, status = 400): ShareDepositResult =>
  ({ ok: false, code, error, status });

/**
 * Records a share deposit by its transaction hash, and credits it once safe.
 *
 * `requireLinkedTo` is set for a customer claiming for themselves: the sender
 * must be one of that account's linked wallets. A partner leaves it unset and
 * passes its own id instead.
 */
export async function creditShareTransfer(input: {
  userId: string;
  txHash: string;
  partnerId?: string;
  requireLinked?: boolean;
}): Promise<ShareDepositResult> {
  const txHash = input.txHash.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
    return refuse("bad_tx_hash", "That is not a transaction hash. It should be 66 characters starting 0x.");
  }

  const treasury = treasuryAddress();
  if (!treasury) return refuse("not_configured", "No treasury is configured.", 503);

  await migrate();
  const sql = db();

  /* Seen before? A retry is a fair question, and the answer is the same row. */
  const [seen] = await sql<{ id: string; user_id: string; security: string; qty: string;
                             from_address: string; status: string }[]>`
    select id::text, user_id::text, security, qty::text, from_address, status
      from capx.share_deposits where lower(tx_hash) = ${txHash}`;
  if (seen) {
    if (seen.user_id !== input.userId) {
      return refuse("tx_already_used", "That transaction has already been credited to someone else.", 409);
    }
    const asset = ASSETS.find((a) => a.symbol === seen.security);
    return { ok: true, depositId: seen.id, security: seen.security, ticker: asset?.ticker ?? seen.security,
      qty: Number(seen.qty), txHash, from: seen.from_address, duplicate: true,
      state: seen.status === "settled" ? "credited" : "pending" };
  }

  let receipt;
  let signer: string;
  try {
    receipt = await publicClient.getTransactionReceipt({ hash: txHash as `0x${string}` });
    signer = receipt.from.toLowerCase();
  } catch {
    return refuse("tx_not_found",
      "That transaction could not be found on Base. If it was only just sent, wait for it to "
      + "confirm and try again.", 404);
  }
  if (receipt.status !== "success") {
    return refuse("tx_reverted", "That transaction failed on Base, so nothing arrived.", 409);
  }
  if (signer === treasury.toLowerCase()) {
    return refuse("not_a_deposit", "That transaction was sent by CAPX itself, so it is not a deposit.", 409);
  }

  const transfers = depositTransfers({ logs: receipt.logs, treasury, signer });
  if (!transfers.length) {
    return refuse("no_transfer_found",
      `That transaction did not transfer a US share from its sender to the CAPX treasury `
      + `(${treasury}). Send the shares directly from your own wallet — not through a swap or `
      + "an app — and check the address.", 409);
  }
  if (transfers.length > 1) {
    return refuse("one_security_per_transaction",
      "That transaction sent more than one security. Send each in its own transaction.", 409);
  }
  const [t] = transfers;

  if (input.requireLinked) {
    const { isLinked } = await import("./walletLink");
    if (!(await isLinked(input.userId, t.from))) {
      return refuse("wallet_not_linked",
        `The shares came from ${t.from}, which is not a wallet linked to this account. Link it `
        + "in Settings first — that is how CAPX knows the shares are yours.", 403);
    }
  }

  /* Token units to shares, by the token's own arithmetic, as the withdrawal does. */
  let qty: number;
  try {
    const [decimals, scaled] = await Promise.all([
      publicClient.readContract({ address: t.asset.token, abi: b20Abi, functionName: "decimals" }),
      publicClient.readContract({ address: t.asset.token, abi: b20Abi,
        functionName: "toScaledBalance", args: [t.raw] }),
    ]);
    qty = Number(formatUnits(scaled as bigint, Number(decimals)));
  } catch {
    return refuse("chain_unreadable", "The share token could not be read just now. Try again shortly.", 503);
  }
  if (!(qty > 0)) return refuse("amount_unreadable", "The transferred amount could not be read.", 409);

  const finality = await finalityOf(receipt.blockNumber);

  /*
   * The row claims the hash before anything is credited, so the same
   * transaction cannot be offered twice while it waits. A race between two
   * claims loses on the unique index, and is answered as a repeat.
   */
  let row: { id: string } | undefined;
  try {
    [row] = await sql<{ id: string }[]>`
      insert into capx.share_deposits
        (user_id, security, qty, tx_hash, from_address, block, partner_id, status)
      values (${input.userId}::uuid, ${t.asset.symbol}, ${qty}, ${txHash}, ${t.from},
              ${receipt.blockNumber.toString()}, ${input.partnerId ?? null}::uuid, 'pending')
      returning id::text`;
  } catch (e) {
    if ((e as { code?: string }).code === "23505") return creditShareTransfer(input);
    throw e;
  }

  if (!finality.safe) {
    return { ok: true, depositId: row!.id, security: t.asset.symbol, ticker: t.asset.ticker, qty,
      txHash, from: t.from, state: "pending", waitingFor: finality.waitingFor };
  }

  await settleOne(row!.id);
  return { ok: true, depositId: row!.id, security: t.asset.symbol, ticker: t.asset.ticker, qty,
    txHash, from: t.from, state: "credited" };
}

/**
 * Credits one recorded deposit. Idempotent twice over: the status flip only
 * happens once, and the ledger ref is unique besides.
 */
async function settleOne(id: string): Promise<boolean> {
  const sql = db();
  const [d] = await sql<{ id: string; user_id: string; security: string; qty: string;
                          tx_hash: string; from_address: string; partner_id: string | null }[]>`
    update capx.share_deposits set status = 'settled', settled_at = now()
     where id = ${id}::uuid and status = 'pending'
     returning id::text, user_id::text, security, qty::text, tx_hash, from_address,
               partner_id::text`;
  if (!d) return false;

  await record([{
    userId: d.user_id, kind: "deposit", asset: d.security, amount: d.qty,
    ref: `share-deposit:${d.id}`,
    /* No price: what was paid elsewhere is not CAPX's to know. */
    metadata: { route: "share-transfer", txHash: d.tx_hash, from: d.from_address, currency: "USD" },
  }]);

  const asset = ASSETS.find((a) => a.symbol === d.security);
  const { notify } = await import("./notify");
  const pretty = Number(d.qty).toLocaleString(undefined, { maximumFractionDigits: 8 });
  await notify({
    userId: d.user_id, kind: "deposit", ref: `share-deposit:${d.id}`, asset: d.security,
    title: `Received ${pretty} ${asset?.ticker ?? d.security}`,
    body: "From your wallet. They are in your portfolio now.",
    url: "/portfolio",
  }).catch(() => {});
  /* A partner hears about it whenever it lands — now, or on a later sweep. */
  if (d.partner_id) {
    const { emit } = await import("./partners");
    void emit(d.partner_id, "deposit.credited", {
      deposit_id: d.id, user_id: d.user_id, token: "SHARES", asset: d.security,
      qty: Number(d.qty), tx_hash: d.tx_hash,
    }).catch(() => {});
  }
  return true;
}

/**
 * Credits every pending share deposit whose block has gone safe.
 *
 * Run on the deposit cron. A transaction that has since vanished — reorged
 * out before it was safe — is failed rather than credited, and a pending row
 * whose block is merely not safe yet is left for the next pass.
 */
export async function settleShareDeposits(): Promise<{ checked: number; settled: number; failed: number }> {
  await migrate();
  const sql = db();
  const pending = await sql<{ id: string; tx_hash: string }[]>`
    select id::text, tx_hash from capx.share_deposits
     where status = 'pending' order by created_at limit 50`;

  let settled = 0, failed = 0;
  for (const p of pending) {
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash: p.tx_hash as `0x${string}` })
        .catch(() => null);
      if (!receipt) {
        /* Not found now is not proof of a reorg: only fail it once it is old. */
        const [{ old }] = await sql<{ old: boolean }[]>`
          select created_at < now() - interval '30 minutes' as old
            from capx.share_deposits where id = ${p.id}::uuid`;
        if (old) {
          await sql`update capx.share_deposits set status = 'failed' where id = ${p.id}::uuid`;
          failed++;
        }
        continue;
      }
      if (receipt.status !== "success") {
        await sql`update capx.share_deposits set status = 'failed' where id = ${p.id}::uuid`;
        failed++;
        continue;
      }
      const finality = await finalityOf(receipt.blockNumber);
      if (finality.safe && (await settleOne(p.id))) settled++;
    } catch { /* left pending for the next pass */ }
  }
  return { checked: pending.length, settled, failed };
}
