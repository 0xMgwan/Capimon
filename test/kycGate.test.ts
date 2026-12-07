import { test } from "node:test";
import assert from "node:assert/strict";
import { kycRefusal } from "../src/lib/auth";

/**
 * Who may transact.
 *
 * Verification used to gate buys and withdrawals only, so an unverified
 * account could still sell — the reasoning being that nobody should be
 * trapped in a position they are trying to exit. CAPX's decision is the
 * stricter one: an unverified account does not transact in either
 * direction, because a sale takes money out of the platform exactly as a
 * withdrawal does and the identity behind it has not been established.
 */

const u = (kycStatus: string | null) => ({ kycStatus });

test("an approved account may do all three", () => {
  for (const a of ["buy", "sell", "withdraw"] as const) {
    assert.equal(kycRefusal(u("approved"), a), null);
  }
});

test("selling is refused for every unapproved state", () => {
  /* The change. Each of these could sell before. */
  for (const s of ["none", "pending", "rejected", null]) {
    const r = kycRefusal(u(s), "sell");
    assert.ok(r, `${s} should not be able to sell`);
    assert.match(r!.error, /sell shares/);
  }
});

test("buying and withdrawing stay refused", () => {
  assert.ok(kycRefusal(u("pending"), "buy"));
  assert.ok(kycRefusal(u("pending"), "withdraw"));
});

test("a missing user is not treated as approved", () => {
  /* Defaults to "none". A null session must never read as a pass. */
  assert.ok(kycRefusal(null, "sell"));
  assert.equal(kycRefusal(null, "sell")!.code, "kyc_none");
});

test("the refusal names the action, so the message is not generic", () => {
  assert.match(kycRefusal(u("none"), "buy")!.error, /buy shares/);
  assert.match(kycRefusal(u("none"), "sell")!.error, /sell shares/);
  assert.match(kycRefusal(u("none"), "withdraw")!.error, /withdraw/);
});

test("the code carries the state, so a client can tell why", () => {
  /* kyc_pending means wait; kyc_none means go and verify. A caller that
     cannot tell them apart shows the wrong screen. */
  assert.equal(kycRefusal(u("pending"), "sell")!.code, "kyc_pending");
  assert.equal(kycRefusal(u("rejected"), "sell")!.code, "kyc_rejected");
  assert.equal(kycRefusal(u("none"), "sell")!.code, "kyc_none");
});

test("an unknown status is refused, not waved through", () => {
  /* Only the exact string "approved" passes. A typo in a migration, or a
     status nobody has thought of yet, must fail closed. */
  for (const s of ["APPROVED", "approved ", "verified", "ok", ""]) {
    assert.ok(kycRefusal(u(s), "sell"), `${JSON.stringify(s)} must not pass`);
  }
});
