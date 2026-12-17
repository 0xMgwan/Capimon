import { NextResponse } from "next/server";
import { currentUser, kycRefusal } from "@/lib/auth";
import { requireDb, bad, boom } from "@/lib/apiHelpers";

export const dynamic = "force-dynamic";

/**
 * Sending your own US shares out of CAPX to a wallet on Base.
 *
 * The sibling of `/api/account/transfer`, which moves a claim between two
 * CAPX accounts and never touches the chain. This one does: the treasury
 * transfers the B20 tokens behind the holding to the address given, and the
 * customer holds them themselves from then on.
 *
 * Verified accounts only, the same gate as any other withdrawal. A send to a
 * wallet is final once mined, so the browser asks the customer to confirm the
 * address first and passes a key made for that confirmation: a retry after a
 * dropped response is the same withdrawal, not a second one.
 */
export async function POST(req: Request) {
  const gate = requireDb();
  if (gate) return gate;
  try {
    const user = await currentUser();
    if (!user) return NextResponse.json({ ok: false, code: "unauthenticated" }, { status: 401 });

    const refusal = kycRefusal(user, "withdraw");
    if (refusal) return NextResponse.json({ ok: false, ...refusal }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const to = String(body.to_address ?? body.to ?? "").trim();
    if (!to) return bad("Which wallet? Paste an address on Base.", "destination_required");

    /*
     * Only to a wallet this account has proved it controls.
     *
     * CAPX's rule for self-custody (walletLink.ts) is that a tokenised share
     * is only ever sent to an address bound by signature to a verified
     * account, so "who holds it" keeps one answer. It also means a stolen
     * session cannot empty a portfolio to an address of the thief's choosing
     * without first signing for that address with its key.
     */
    const { isLinked } = await import("@/lib/walletLink");
    if (!(await isLinked(user.id, to))) {
      return bad("Link that wallet to your account first, in Settings. CAPX only sends shares "
        + "to wallets you have proved are yours.", "wallet_not_linked", 403);
    }

    /*
     * Scoped to this user, so a key cannot reach anyone else's withdrawal.
     * A missing key still works; it just is not protected against a retry.
     */
    const clientKey = String(body.key ?? "").trim().slice(0, 100);
    const key = `${user.id}:${clientKey || crypto.randomUUID()}`;

    const { withdrawSharesToWallet } = await import("@/lib/walletWithdrawal");
    const result = await withdrawSharesToWallet({
      userId: user.id,
      security: String(body.security ?? ""),
      qty: body.qty,
      to,
      key,
      via: "capx",
    });

    if (!result.ok) {
      const { status, ...rest } = result;
      return NextResponse.json(rest, { status });
    }
    return NextResponse.json({
      ok: true,
      security: result.security,
      ticker: result.ticker,
      qty: result.qty,
      to_address: result.to,
      tx_hash: result.txHash,
      explorer: result.explorer,
    });
  } catch (e) {
    return boom(e, "Could not send those shares.");
  }
}
