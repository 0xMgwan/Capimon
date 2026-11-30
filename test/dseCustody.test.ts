import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cdsAccount, pledgeQuantityFor, DseCustodyError, upstreamVerdict,
} from "../src/lib/dseCustody";

/**
 * The parts that can be wrong without the network being involved.
 *
 * The two account numbers the API's field names get backwards, and the
 * rounding direction on a fractional book. Both are mistakes that type-check,
 * run, and are only discovered by their consequences.
 */

// ── the two accounts ─────────────────────────────────────────────────────

test("a broker-shaped account is refused for the holdings enquiry", () => {
  /* holdings/by-cds takes an investor CDS account, unambiguously. A
     B21/C-shaped value is a broker safe-custody account and belongs
     elsewhere, so it is caught rather than queried. */
  assert.throws(() => cdsAccount("B21/C"), (e: unknown) => {
    assert.ok(e instanceof DseCustodyError);
    assert.equal(e.code, "bad_account");
    return true;
  });
});

test("a CDS account is accepted without a guessed format", () => {
  /* The numbering is not documented to us, so anything that is not the one
     pattern we know belongs elsewhere goes through. Refusing on a guess
     would reject real accounts. */
  assert.equal(cdsAccount("0123456789"), "0123456789");
  assert.equal(cdsAccount("cds-99/x"), "CDS-99/X");
});

test("an empty CDS account is refused", () => {
  assert.throws(() => cdsAccount("   "), /required/);
});

// ── the rounding direction ───────────────────────────────────────────────

test("a fractional book rounds the pledge up, never down", () => {
  /* 10,000 TZS of a 2,750 TZS share is 3.63 shares. Pledging 3 leaves the
     book short; pledging 4 leaves CAPX holding the remainder, which is the
     side to be wrong on. */
  assert.equal(pledgeQuantityFor(10_000 / 2_750), 4);
  assert.equal(pledgeQuantityFor(0.0001), 1);
  assert.equal(pledgeQuantityFor(100.5), 101);
});

test("a whole quantity is not rounded up to the next share", () => {
  /* Without the epsilon, a sum of fractional claims that lands on a whole
     number by arithmetic rather than exactly — 0.1 + 0.2 + ... — would pledge
     one share more every time it was recalculated. */
  assert.equal(pledgeQuantityFor(4), 4);
  assert.equal(pledgeQuantityFor(0.1 + 0.2 + 0.7), 1);
  assert.equal(pledgeQuantityFor(3 * (1 / 3)), 1);
});

test("holding nothing pledges nothing", () => {
  assert.equal(pledgeQuantityFor(0), 0);
  assert.equal(pledgeQuantityFor(-5), 0);
});

// ── the CSD's verdict inside the exchange's success ─────────────────────

test("the UAT envelope's upstream rejection is read as a refusal", () => {
  /* Captured 30 Nov 2026: the exchange returned code 2000, "Pledge
     instruction accepted", carrying this. The holdings did not move. Read as
     a null — no `accepted` field — the desk polls for a lock that was
     refused while the request was still open. */
  const v = upstreamVerdict({
    code: "6001",
    message: "Pledge balance upstream rejected (502)",
    timestamp: "2026-11-30T12:13:23.472320737Z",
  });
  assert.equal(v.accepted, false);
  assert.equal(v.code, "6001");
  assert.match(v.message!, /rejected \(502\)/);
});

test("an upstream 2000 is the CSD's yes", () => {
  assert.equal(upstreamVerdict({ code: "2000", message: "ok" }).accepted, true);
});

test("the documented boolean wins over a code", () => {
  /* Their guide documents `accepted`. If a future response sends both, the
     documented field is the one they stand behind. */
  assert.equal(upstreamVerdict({ accepted: false, code: "2000" }).accepted, false);
  assert.equal(upstreamVerdict({ accepted: true, code: "6001" }).accepted, true);
});

test("no upstream at all is null, never a yes", () => {
  assert.equal(upstreamVerdict(null).accepted, null);
  assert.equal(upstreamVerdict({}).accepted, null);
  assert.equal(upstreamVerdict({ message: "processing" }).accepted, null);
});

test("a numeric code is read like a string one", () => {
  /* Their codes arrive as strings today; the exchange layer sends some as
     numbers. A 6001 that arrived unquoted must not fall through to null. */
  assert.equal(upstreamVerdict({ code: 6001 }).accepted, false);
  assert.equal(upstreamVerdict({ code: 2000 }).accepted, true);
});

test("a blank message is null rather than an empty sentence", () => {
  /* So the reason reads "did not accept the instruction" and not
     "did not accept the instruction: ". */
  assert.equal(upstreamVerdict({ code: "6001", message: "   " }).message, null);
});
