import { NextResponse } from "next/server";
import { currentUser, kycRefusal } from "@/lib/auth";
import { requireDb, bad, boom } from "@/lib/apiHelpers";

export const dynamic = "force-dynamic";

/**
 * Bringing US shares into CAPX from your own wallet.
 *
 * GET says where to send them and from which wallets, so the page never shows
 * a cached or guessed address. POST claims a transfer by its hash. The shares
 * must come from a wallet linked to this account — that is what makes a hash
 * anyone can read on a block explorer into a claim only its owner can make.
 */
export async function GET() {
  const gate = requireDb();
  if (gate) return gate;
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ ok: false, code: "unauthenticated" }, { status: 401 });

    const [{ treasuryAddress }, { linkedWallets }, { ASSETS }] = await Promise.all([
      import("@/lib/treasury"), import("@/lib/walletLink"), import("@/lib/assets"),
    ]);
    return NextResponse.json({
      ok: true,
      deposit_address: treasuryAddress(),
      chain: "base",
      linked_wallets: (await linkedWallets(user.id)).map((w) => w.address),
      securities: ASSETS.map((a) => ({ symbol: a.symbol, ticker: a.ticker, token: a.token })),
    }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return boom(e, "Could not load the deposit details.");
  }
}

export async function POST(req: Request) {
  const gate = requireDb();
  if (gate) return gate;
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ ok: false, code: "unauthenticated" }, { status: 401 });

    /* Shares are only credited to verified accounts, as trades and transfers are. */
    const refusal = kycRefusal(user, "buy");
    if (refusal) return NextResponse.json({ ok: false, ...refusal }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const txHash = String(body.tx_hash ?? "").trim();
    if (!txHash) return bad("Paste the transaction hash of your transfer.", "tx_hash_required");

    const { creditShareTransfer } = await import("@/lib/shareDeposits");
    const result = await creditShareTransfer({ userId: user.id, txHash, requireLinked: true });
    if (!result.ok) {
      const { status, ...rest } = result;
      return NextResponse.json(rest, { status });
    }
    return NextResponse.json({
      ok: true,
      status: result.state,
      security: result.security,
      ticker: result.ticker,
      qty: result.qty,
      tx_hash: result.txHash,
      waiting_for: result.state === "pending" ? result.waitingFor ?? null : null,
    }, { status: result.state === "pending" ? 202 : 200 });
  } catch (e) {
    return boom(e, "Could not check that deposit.");
  }
}
