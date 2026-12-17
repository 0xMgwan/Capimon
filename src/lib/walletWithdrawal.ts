import "server-only";
import {
  isAddress, getAddress, formatUnits, parseUnits, BaseError, ContractFunctionRevertedError,
} from "viem";
import { publicClient } from "./chain";
import { USDC_BASE, ASSETS, type AssetMeta } from "./assets";
import { b20Abi } from "./abis";
import { balanceOf, record } from "./ledger";
import { signer, treasuryAddress, treasuryWrite, ensureTreasuryFunded } from "./treasury";
import { canonicalSecurity } from "./transfers";

/**
 * Paying a dollar balance out to a wallet instead of to a phone.
 *
 * Every withdrawal CAPX had went to mobile money or a bank, priced in
 * shillings, because that is how somebody in Dar takes money out. A partner's
 * customer who deposited USDC and wants USDC back had no way to get it: the
 * only exits converted to shillings and paid a Tanzanian rail, which for
 * somebody who never wanted shillings is a round trip through two spreads to
 * end up somewhere they cannot use.
 *
 * So this is the dollar exit. The treasury signs an ordinary USDC transfer on
 * Base to an address the customer names. No conversion, no rail, no fee of
 * ours.
 *
 * ## The order of operations is the whole design
 *
 * Debit the ledger, then send. Not the other way round, and the reason is
 * which failure you would rather have:
 *
 *   Debit first — a crash between the two leaves the customer short and the
 *   money still in custody. Solvency shows a surplus, the desk can see it,
 *   and it is repairable by giving the balance back.
 *
 *   Send first — a crash leaves the money gone and the balance intact, so the
 *   customer can spend it again. That is not repairable; it is a double
 *   spend with a transaction hash attached.
 *
 * ## And a refund is only safe when nothing moved
 *
 * Once a transaction is broadcast it may confirm whatever we observe next, so
 * a timeout waiting for a receipt is *not* permission to hand the balance
 * back — doing that pays the customer twice. The refund therefore happens
 * only on failures that provably precede broadcast, and anything after it is
 * left debited with the hash recorded for a person to settle. `payout.ts`
 * draws the same line for the same reason.
 */

/** Below this the network fee and the bookkeeping cost more than it moves. */
export const MIN_WITHDRAWAL_USDC = 1;

export type UsdcWithdrawalResult =
  | { ok: true; txHash: `0x${string}`; amount: number; to: `0x${string}`; explorer: string }
  | { ok: false; code: string; error: string; status: number };

const refuse = (code: string, error: string, status = 400): UsdcWithdrawalResult =>
  ({ ok: false, code, error, status });

/**
 * Checks an address the way a person pasting one needs it checked.
 *
 * Checksummed on the way out so what is echoed back is canonical, and the two
 * addresses that are always a mistake are refused by name: the zero address
 * burns the money, and CAPX's own treasury would credit nobody while leaving
 * the customer debited.
 */
export function parseDestination(raw: string): { ok: true; address: `0x${string}` }
  | { ok: false; error: string } {
  const v = raw.trim();
  if (!v) return { ok: false, error: "A destination address is required." };
  if (!isAddress(v)) {
    return { ok: false, error: "That is not a valid address. It should be 42 characters starting 0x." };
  }
  const address = getAddress(v);
  if (/^0x0+$/i.test(address)) {
    return { ok: false, error: "That is the zero address — anything sent there is destroyed." };
  }
  const treasury = treasuryAddress();
  if (treasury && address.toLowerCase() === treasury.toLowerCase()) {
    return { ok: false, error: "That is CAPX's own treasury. Send to the customer's wallet." };
  }
  return { ok: true, address };
}

/**
 * Sends part of a customer's dollar balance to an address on Base.
 *
 * `key` makes the whole thing idempotent: the ledger refs are derived from it
 * and the unique index on `ref` means a retry after an uncertain response
 * debits nobody twice. Callers should derive it from something stable about
 * the request rather than from the clock.
 */
export async function withdrawUsdcToWallet(input: {
  userId: string;
  amount: number;
  to: string;
  key: string;
  /** Recorded on the ledger entry so the desk can see who asked. */
  via?: string;
}): Promise<UsdcWithdrawalResult> {
  const dest = parseDestination(input.to);
  if (!dest.ok) return refuse("bad_destination", dest.error);

  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return refuse("bad_amount", "The amount must be a positive number of USDC.");
  }
  if (amount < MIN_WITHDRAWAL_USDC) {
    return refuse("below_minimum",
      `The smallest wallet withdrawal is ${MIN_WITHDRAWAL_USDC} USDC.`);
  }

  /*
   * Rounded to the token's own precision before anything is checked against
   * it, so the figure the balance is tested against is the figure that gets
   * sent. Six decimals of USDC and a float that says 10.0000004 otherwise
   * disagree about whether the balance covers it.
   */
  const usdc = Math.floor(amount * 1e6) / 1e6;

  const held = await balanceOf(input.userId, "USDC").catch(() => null);
  if (held === null) {
    return refuse("balance_unreadable",
      "The customer's balance could not be read just now. Nothing was sent; try again.", 503);
  }
  if (usdc > held + 1e-9) {
    return refuse("insufficient_balance",
      `That customer holds ${held.toFixed(6)} USDC.`, 409);
  }

  const treasury = treasuryAddress();
  if (!treasury) return refuse("not_configured", "No treasury is configured.", 503);

  /*
   * Debited before a transaction exists, so the worst case is a customer
   * owed money CAPX still holds rather than money CAPX no longer holds and
   * the customer can spend again.
   */
  const ref = `usdc-withdrawal:${input.key}`;
  const debit = await record([{
    userId: input.userId, kind: "withdrawal", asset: "USDC", amount: (-usdc).toString(),
    ref,
    metadata: { destination: dest.address, chain: "base", ...(input.via ? { via: input.via } : {}) },
  }]);

  /*
   * A duplicate key means this exact withdrawal was already accepted. Saying
   * "sent" without a hash would be a guess, so the caller is told plainly
   * that it is a repeat and pointed at the activity record.
   */
  if (debit.duplicate) {
    return refuse("already_submitted",
      "A withdrawal with this key was already accepted. Check the customer's activity for it "
      + "rather than sending a second one.", 409);
  }

  let broadcast = false;
  try {
    /* The dollars may be earning, or sitting at nTZS; this is the one place
       that knows how to get them back onto the treasury. */
    await ensureTreasuryFunded(usdc, treasury);

    const { account, wallet } = signer();
    const value = parseUnits(usdc.toFixed(6), 6);

    const balance = (await publicClient.readContract({
      address: USDC_BASE, abi: b20Abi, functionName: "balanceOf", args: [account.address],
    })) as bigint;
    if (balance < value) {
      throw new Error(
        `The treasury holds ${Number(formatUnits(balance, 6)).toFixed(2)} USDC and this needs `
        + `${usdc.toFixed(2)}. Nothing was sent.`);
    }

    const hash = await wallet.writeContract({
      address: USDC_BASE, abi: b20Abi, functionName: "transfer", args: [dest.address, value],
    });
    /* From here a refund would pay twice: the transaction is public and may
       confirm whatever happens to this process. */
    broadcast = true;

    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      /*
       * A reverted transfer moved nothing — the chain says so, which is the
       * one post-broadcast outcome certain enough to refund.
       */
      await refund(input.userId, usdc, input.key, "the transfer reverted onchain");
      return refuse("transfer_reverted",
        "The transfer reverted onchain and the balance has been returned.", 502);
    }

    /*
     * The hash goes onto the withdrawal itself, not a second entry.
     *
     * A zero-amount row carrying the hash would have been simpler to write
     * and would have shown the customer a "0 USDC" line in their activity
     * next to the real one. The debit is the event; the hash is a fact about
     * it, so it belongs in that row's metadata — which is only knowable
     * after the send, hence the update rather than a richer insert.
     */
    const { db } = await import("./db");
    await db()`
      update capx.ledger_entries
         set metadata = metadata || ${JSON.stringify({ txHash: hash })}::jsonb
       where ref = ${ref}`.catch(() => null);

    return {
      ok: true, txHash: hash, amount: usdc, to: dest.address,
      explorer: `https://basescan.org/tx/${hash}`,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : "The withdrawal did not go through.";
    if (!broadcast) {
      await refund(input.userId, usdc, input.key, message);
      return refuse("withdrawal_failed",
        `${message} Nothing was sent and the balance is unchanged.`, 502);
    }
    /*
     * Broadcast, then lost sight of. The money may well arrive, so the debit
     * stands and somebody is told rather than the balance being handed back
     * on a guess.
     */
    await alertStranded(input.userId, usdc, dest.address, input.key, message);
    return refuse("withdrawal_uncertain",
      "The transfer was broadcast but its outcome could not be confirmed. The balance stays "
      + "debited and CAPX is checking it — do not retry, as that would send twice.", 502);
  }
}

async function refund(userId: string, usdc: number, key: string, reason: string) {
  await record([{
    userId, kind: "adjustment", asset: "USDC", amount: usdc.toString(),
    ref: `usdc-withdrawal:${key}:refund`,
    metadata: { reason },
  }]).catch(() => null);
}

/**
 * Names the asset rather than assuming dollars.
 *
 * This said "USDC" unconditionally, which on a shilling withdrawal would have
 * put "25000 USDC" in front of whoever had to settle it — off by three orders
 * of magnitude and in the wrong currency, in the one message whose entire job
 * is to be acted on correctly.
 */
async function alertStranded(
  userId: string, amount: number, to: string, key: string, reason: string,
  asset: string = "USDC",
) {
  const { sendMail } = await import("./mail");
  const pretty = asset === "TZS"
    ? `${Math.round(amount).toLocaleString()} TZS (as nTZS)`
    : `${amount} ${asset}`;
  const where = asset === "TZS"
    ? "Check the omnibus wallet's recent transfers and the nTZS transfers log"
    : "Check the treasury's recent transactions on Basescan";
  await sendMail({
    subject: "CAPX: a wallet withdrawal was sent but not confirmed",
    text: `User ${userId} withdrew ${pretty} to ${to} (key ${key}).\n\n`
        + `It was submitted and the outcome could not be read: ${reason}\n\n`
        + `The balance stays debited because refunding something that may have moved pays `
        + `twice. ${where}: if it went, nothing more is needed; if it never landed, refund `
        + `the balance by hand.`,
  }).catch(() => null);
}

/* ------------------------------------------------------- shillings out -- */

/** Below this the transfer is not worth the bookkeeping either side of it. */
export const MIN_WITHDRAWAL_TZS = 1_000;

export type NtzsWithdrawalResult =
  | { ok: true; amountTzs: number; to: `0x${string}`; txHash: string | null; reference: string }
  | { ok: false; code: string; error: string; status: number };

/**
 * Sends a shilling balance to a wallet as nTZS, rather than to a phone.
 *
 * The mirror of the dollar exit, and the one a NEDApay customer actually
 * wants after selling a Dar es Salaam share: they hold nTZS everywhere else
 * in their life, so paying them out through a mobile money rail converts a
 * balance they already understand into one more rail, one more fee and a
 * reconciliation nobody asked for.
 *
 * ## Why this cannot be signed the way USDC is
 *
 * The treasury is an ordinary EOA and signs its own USDC. Shillings are not
 * the treasury's to sign: client TZS balances are backed by nTZS sitting in
 * the omnibus, which belongs to nTZS and has no key CAPX holds. The only way
 * out is the transfers API, sourced by `fromUserId` — the same endpoint, in
 * the opposite direction, that credits a deposit when a partner sends nTZS in.
 *
 * So there are two moving parts rather than one: the omnibus must actually
 * hold the shillings, which `ensureNtzsHasTzs` arranges by walking dollars
 * back and converting them, and then the transfer is requested.
 *
 * ## The same refund rule, for a different reason
 *
 * `withdrawUsdcToWallet` refuses to refund after broadcast because the
 * transaction is already public. Here the uncertainty is an HTTP one: a
 * timeout against the transfers API may still have moved money. nTZS says so
 * itself — `NtzsError.retry === "verify"` means exactly "this may have
 * happened" — and `payout.ts` already treats that as do-not-refund. The same
 * rule applies, read off the same field.
 */
export async function withdrawNtzsToWallet(input: {
  userId: string;
  amountTzs: number;
  to: string;
  key: string;
  via?: string;
}): Promise<NtzsWithdrawalResult> {
  const dest = parseDestination(input.to);
  if (!dest.ok) return { ok: false, code: "bad_destination", error: dest.error, status: 400 };

  const amountTzs = Math.round(Number(input.amountTzs));
  if (!Number.isFinite(amountTzs) || amountTzs <= 0) {
    return { ok: false, code: "bad_amount",
      error: "The amount must be a positive number of shillings.", status: 400 };
  }
  if (amountTzs < MIN_WITHDRAWAL_TZS) {
    return { ok: false, code: "below_minimum",
      error: `The smallest wallet withdrawal is ${MIN_WITHDRAWAL_TZS.toLocaleString()} TZS.`,
      status: 400 };
  }

  const held = await balanceOf(input.userId, "TZS").catch(() => null);
  if (held === null) {
    return { ok: false, code: "balance_unreadable",
      error: "The customer's balance could not be read just now. Nothing was sent; try again.",
      status: 503 };
  }
  if (amountTzs > held + 1e-9) {
    return { ok: false, code: "insufficient_balance",
      error: `That customer holds ${Math.floor(held).toLocaleString()} TZS.`, status: 409 };
  }

  /* Debited first, for the reason set out at the top of this file: money
     owed and still held is repairable, money gone and still spendable is not. */
  const ref = `ntzs-withdrawal:${input.key}`;
  const debit = await record([{
    userId: input.userId, kind: "withdrawal", asset: "TZS", amount: (-amountTzs).toString(),
    ref,
    metadata: { destination: dest.address, chain: "base", token: "NTZS",
                ...(input.via ? { via: input.via } : {}) },
  }]);
  if (debit.duplicate) {
    return { ok: false, code: "already_submitted",
      error: "A withdrawal with this key was already accepted. Check the customer's activity "
           + "for it rather than sending a second one.", status: 409 };
  }

  try {
    const { ensureNtzsHasTzs } = await import("./ntzsFunding");
    const { transferNtzs } = await import("./ntzs");
    const { omnibusUserId } = await import("./omnibus");

    /* The shillings may currently be dollars in the treasury; this walks them
       back and converts, confirming each step before the next. */
    await ensureNtzsHasTzs(amountTzs);

    const result = await transferNtzs({
      fromUserId: await omnibusUserId(),
      toAddress: dest.address,
      amountTzs,
      purpose: "customer_withdrawal",
      /* nTZS keys its own idempotency on this, so a retry inside their API is
         the same transfer rather than a second one. */
      reference: input.key,
    });

    const txHash = typeof result.txHash === "string" ? result.txHash : null;
    if (txHash) {
      const { db } = await import("./db");
      await db()`
        update capx.ledger_entries
           set metadata = metadata || ${JSON.stringify({ txHash })}::jsonb
         where ref = ${ref}`.catch(() => null);
    }

    return { ok: true, amountTzs, to: dest.address, txHash, reference: String(result.id ?? input.key) };
  } catch (e) {
    const { NtzsError } = await import("./ntzs");
    const err = e instanceof NtzsError ? e : null;
    const message = e instanceof Error ? e.message : "The transfer did not go through.";

    /*
     * "verify" is nTZS saying it may have moved the money. Refunding on that
     * pays the customer twice, so the debit stands and a person settles it —
     * the same call payout.ts makes on the same field.
     */
    if (err?.retry === "verify") {
      await alertStranded(input.userId, amountTzs, dest.address, input.key,
        `${message} (nTZS reported an uncertain outcome)`, "TZS");
      return { ok: false, code: "withdrawal_uncertain",
        error: "The transfer was requested but its outcome could not be confirmed. The balance "
             + "stays debited and CAPX is checking it — do not retry, as that would send twice.",
        status: 502 };
    }

    await record([{
      userId: input.userId, kind: "adjustment", asset: "TZS", amount: amountTzs.toString(),
      ref: `${ref}:refund`,
      metadata: { reason: message },
    }]).catch(() => null);
    return { ok: false, code: "withdrawal_failed",
      error: `${message} Nothing was sent and the balance is unchanged.`, status: 502 };
  }
}

/* ---------------------------------------------------------- shares out -- */

/**
 * The smallest share withdrawal.
 *
 * Small enough that nobody is refused a real holding. It also keeps every
 * quantity printable as a plain decimal: below a millionth JavaScript writes
 * numbers in exponent form, and "1e-7" is not something a token amount can
 * be parsed from.
 */
export const MIN_WITHDRAWAL_SHARES = 0.000001;

/**
 * The US security a caller means, whichever spelling they used.
 *
 * Accepts the token's symbol (NVDAc) or the company's ticker (NVDA), in any
 * case, because a partner integrating this will reach for the ticker and is
 * right to. The answer is always the registry entry, so the ledger is debited
 * under the exact `asset` it credited the shares to.
 *
 * Only the US board. A Dar es Salaam share is a CSD-registered security whose
 * token only moves between investors the registry has approved, so sending one
 * to an arbitrary wallet is a different conversation and not this function.
 */
export function usSecurity(requested: string): AssetMeta | null {
  const bySymbol = canonicalSecurity(requested, ASSETS.map((a) => a.symbol));
  if (bySymbol) return ASSETS.find((a) => a.symbol === bySymbol) ?? null;
  const byTicker = canonicalSecurity(requested, ASSETS.map((a) => a.ticker));
  return byTicker ? ASSETS.find((a) => a.ticker === byTicker) ?? null : null;
}

/**
 * A share quantity as the exact decimal string that is debited and sent.
 *
 * One string serves both, so the ledger and the chain cannot disagree about
 * how many shares left. Digits beyond the token's own precision are dropped,
 * never rounded up: rounding up sends a fraction more than was debited.
 */
export function shareQuantity(qty: unknown, decimals: number):
  { ok: true; text: string; qty: number } | { ok: false; error: string } {
  const n = Number(qty);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, error: "The quantity must be a positive number of shares." };
  }
  if (n < MIN_WITHDRAWAL_SHARES) {
    return { ok: false, error: `The smallest share withdrawal is ${MIN_WITHDRAWAL_SHARES} of a share.` };
  }
  const plain = String(n);
  if (!/^\d+(\.\d+)?$/.test(plain)) {
    return { ok: false, error: "That quantity could not be read as a plain decimal." };
  }
  const [whole, frac = ""] = plain.split(".");
  const kept = frac.slice(0, Math.max(0, decimals)).replace(/0+$/, "");
  const text = kept ? `${whole}.${kept}` : whole;
  const out = Number(text);
  if (!(out > 0)) {
    return { ok: false, error: "That quantity is smaller than the token can represent." };
  }
  return { ok: true, text, qty: out };
}

export type ShareWithdrawalResult =
  | { ok: true; txHash: `0x${string}`; security: string; ticker: string; qty: number;
      to: `0x${string}`; explorer: string }
  | { ok: false; code: string; error: string; status: number };

/**
 * Sends a customer's US shares out of custody to a wallet they name.
 *
 * The shares already exist as B20 tokens in the treasury. Every client
 * position is backed one for one by them, which is what solvency checks. So
 * a withdrawal is the USDC exit with a different token: debit the customer's
 * claim, and have the treasury transfer the tokens that backed it. Owed and
 * held fall together, so the solvency picture does not move.
 *
 * ## What is different from dollars
 *
 * Two things, both checked before anything is debited.
 *
 * Units. The ledger counts shares; the token moves raw units, and the two
 * differ by the B20 multiplier that every split and dividend adjusts. The
 * conversion is asked of the token itself (`toRawBalance`) rather than done
 * in floating point here, so it matches to the last unit what the token will
 * count as having left.
 *
 * Permission. A tokenised equity is a regulated instrument and its issuer may
 * limit who can hold it. The transfer is simulated from the treasury first,
 * so a destination the token would refuse is refused here, with the customer
 * still holding everything, rather than discovered as a revert after the
 * debit.
 *
 * ## What the customer keeps
 *
 * Nothing is sold, so nothing is realised: the debit carries no price, which
 * is how cost-basis replay knows to remove the basis without booking a gain.
 * Moving shares to your own wallet is not a disposal.
 */
export async function withdrawSharesToWallet(input: {
  userId: string;
  security: string;
  qty: number | string;
  to: string;
  key: string;
  via?: string;
}): Promise<ShareWithdrawalResult> {
  const refuseShares = (code: string, error: string, status = 400): ShareWithdrawalResult =>
    ({ ok: false, code, error, status });

  const dest = parseDestination(input.to);
  if (!dest.ok) return refuseShares("bad_destination", dest.error);

  const asset = usSecurity(String(input.security ?? ""));
  if (!asset) {
    return refuseShares("unsupported_security",
      `${String(input.security ?? "").trim() || "That"} cannot be sent to a wallet. `
      + "Only US shares can be withdrawn onchain for now.", 400);
  }

  const treasury = treasuryAddress();
  if (!treasury) return refuseShares("not_configured", "No treasury is configured.", 503);

  /* The token's own precision decides how finely a quantity can be sent. */
  let decimals: number;
  try {
    decimals = Number(await publicClient.readContract({
      address: asset.token, abi: b20Abi, functionName: "decimals",
    }));
  } catch {
    return refuseShares("chain_unreadable",
      "The share token could not be read just now. Nothing was sent; try again.", 503);
  }

  const parsed = shareQuantity(input.qty, decimals);
  if (!parsed.ok) return refuseShares("bad_quantity", parsed.error);
  const qty = parsed.qty;

  const held = await balanceOf(input.userId, asset.symbol).catch(() => null);
  if (held === null) {
    return refuseShares("balance_unreadable",
      "The customer's holding could not be read just now. Nothing was sent; try again.", 503);
  }
  if (qty > held + 1e-9) {
    return refuseShares("insufficient_shares",
      `That customer holds ${held.toLocaleString(undefined, { maximumFractionDigits: 8 })} `
      + `${asset.ticker}.`, 409);
  }

  /*
   * Ledger shares to token units, by the token's arithmetic.
   *
   * `scaledBalanceOf` is what the treasury's holding reads as in shares, so
   * the share count parsed at the token's decimals is a scaled amount, and
   * `toRawBalance` turns it into what `transfer` moves.
   */
  let raw: bigint;
  try {
    const scaled = parseUnits(parsed.text, decimals);
    raw = (await publicClient.readContract({
      address: asset.token, abi: b20Abi, functionName: "toRawBalance", args: [scaled],
    })) as bigint;
  } catch {
    return refuseShares("chain_unreadable",
      "The share token could not be read just now. Nothing was sent; try again.", 503);
  }
  if (raw <= 0n) {
    return refuseShares("bad_quantity", "That quantity is smaller than the token can send.");
  }

  /*
   * Before anything is debited, ask the chain whether this transfer would go
   * through. A revert here is a definite no from the token: the treasury is
   * short, or the issuer does not allow that holder. Either way the customer
   * still holds everything and is told plainly.
   */
  try {
    await publicClient.simulateContract({
      account: treasury, address: asset.token, abi: b20Abi,
      functionName: "transfer", args: [dest.address, raw],
    });
  } catch (e) {
    const reverted = e instanceof BaseError
      && e.walk((err) => err instanceof ContractFunctionRevertedError) !== null;
    if (reverted) {
      return refuseShares("transfer_refused",
        `The ${asset.ticker} token would not accept this transfer to that address, so nothing `
        + "was sent and the shares are still in the account. The issuer may restrict which "
        + "wallets can hold it. Try a different wallet, or contact CAPX.", 422);
    }
    return refuseShares("chain_unreadable",
      "The transfer could not be checked against the chain just now. Nothing was sent; try again.",
      503);
  }

  /* The basis that goes back with the shares if they have to be returned. */
  const { positionCosts } = await import("./pnl");
  const pos = await positionCosts(input.userId).then((m) => m.get(asset.symbol)).catch(() => null);
  const avgCost = pos && pos.avgCost > 0 ? pos.avgCost : null;

  /* Debited first, for the reason at the top of this file. */
  const ref = `share-withdrawal:${input.key}`;
  const debit = await record([{
    userId: input.userId, kind: "withdrawal", asset: asset.symbol, amount: `-${parsed.text}`,
    ref,
    /* No price: this is not a sale, so replay removes the basis and books nothing. */
    metadata: { destination: dest.address, chain: "base", token: asset.token, currency: "USD",
                ...(input.via ? { via: input.via } : {}) },
  }]);
  if (debit.duplicate) {
    return refuseShares("already_submitted",
      "A withdrawal with this key was already accepted. Check the activity for it rather "
      + "than sending a second one.", 409);
  }

  const giveBack = (reason: string) => record([{
    userId: input.userId, kind: "adjustment", asset: asset.symbol, amount: parsed.text,
    ref: `${ref}:refund`,
    /* Back at what they cost, so the refund restores the basis the debit removed. */
    metadata: { reason, currency: "USD", ...(avgCost ? { price: avgCost } : {}) },
  }]).catch(() => null);

  let broadcast = false;
  try {
    /* Through the treasury's nonce queue, so it cannot collide with an order. */
    const hash = await treasuryWrite({
      address: asset.token, abi: b20Abi, functionName: "transfer", args: [dest.address, raw],
    });
    broadcast = true;

    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") {
      await giveBack("the share transfer reverted onchain");
      return refuseShares("transfer_reverted",
        "The transfer reverted onchain and the shares have been returned to the account.", 502);
    }

    const { db } = await import("./db");
    await db()`
      update capx.ledger_entries
         set metadata = metadata || ${JSON.stringify({ txHash: hash })}::jsonb
       where ref = ${ref}`.catch(() => null);

    const { notify } = await import("./notify");
    const pretty = qty.toLocaleString(undefined, { maximumFractionDigits: 8 });
    await notify({
      userId: input.userId, kind: "withdrawal", ref, asset: asset.symbol,
      title: `Sent ${pretty} ${asset.ticker} to your wallet`,
      body: `To ${dest.address.slice(0, 6)}…${dest.address.slice(-4)} on Base.`,
      url: "/activity",
    }).catch(() => {});

    return {
      ok: true, txHash: hash, security: asset.symbol, ticker: asset.ticker, qty,
      to: dest.address, explorer: `https://basescan.org/tx/${hash}`,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : "The withdrawal did not go through.";
    if (!broadcast) {
      await giveBack(message);
      return refuseShares("withdrawal_failed",
        `${message} Nothing was sent and the shares are still in the account.`, 502);
    }
    await alertStranded(input.userId, qty, dest.address, input.key, message, asset.symbol);
    return refuseShares("withdrawal_uncertain",
      "The transfer was broadcast but its outcome could not be confirmed. The shares stay "
      + "debited and CAPX is checking it — do not retry, as that would send twice.", 502);
  }
}
