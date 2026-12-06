import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomeOf } from "../src/lib/pledges";

/**
 * What a sent instruction amounts to.
 *
 * The exchange gives two answers that do not agree. Their guide calls
 * `data.upstream.accepted` the final confirmation; their email says the CSD
 * validates further during processing. So acceptance alone never reaches
 * `confirmed` here — the holdings have to have moved — and the cost of being
 * wrong in that direction is a wasted poll, against tokens minted on an
 * unapplied lock the other way.
 */

const o = (upstreamAccepted: boolean | null, movedBy: number, quantity = 100) =>
  outcomeOf({ upstreamAccepted, movedBy, quantity });

test("accepted, and the holdings moved: confirmed", () => {
  assert.deepEqual(o(true, 100), { status: "confirmed", reason: null });
});

test("moving by more than asked is still confirmed", () => {
  /* Somebody else's pledge can land in the same window. The question is
     whether ours was applied, not whether the total matches exactly. */
  assert.equal(o(true, 150).status, "confirmed");
});

test("accepted, holdings unmoved: unconfirmed, and it says how far", () => {
  const r = o(true, 40);
  assert.equal(r.status, "unconfirmed");
  assert.match(r.reason!, /40 of 100/);
});

test("acceptance alone is never enough", () => {
  /* The guide calls upstream.accepted final. If that is the accurate half,
     this costs one extra read. If the email is, believing it would mint
     against a lock that was never applied. */
  assert.notEqual(o(true, 0).status, "confirmed");
});

test("an explicit refusal ends it", () => {
  const r = o(false, 0);
  assert.equal(r.status, "failed");
  assert.match(r.reason!, /did not accept/);
});

test("a refusal is failed even if the holdings happen to have moved", () => {
  /* A move alongside a refusal is somebody else's lock, not ours. Reading it
     as our success would back tokens on a stranger's pledge. */
  assert.equal(o(false, 100).status, "failed");
});

test("a missing accepted flag is unconfirmed, never a yes", () => {
  /* Their notes say to treat absent or null as unconfirmed. */
  const r = o(null, 0);
  assert.equal(r.status, "unconfirmed");
  assert.match(r.reason!, /did not say whether it accepted/);
});

test("a null flag with the holdings moved is still confirmed", () => {
  /* The holdings are the evidence. If they moved, the lock is applied,
     whatever the envelope failed to say. */
  assert.equal(o(null, 100).status, "confirmed");
});

test("a backwards move never counts as progress", () => {
  /* confirm() computes movedBy with the sign of the action, so a hold whose
     pledged balance fell arrives here negative and must not pass. */
  assert.equal(o(true, -100).status, "unconfirmed");
});

// ── what the CSD itself said ────────────────────────────────────────────

test("a refusal carries the CSD's own words through", () => {
  /* "Pledge balance upstream rejected (502)" tells the desk to wait for the
     CSD to come back. "the CSD did not accept the instruction" sends them
     looking for a fault of ours. */
  const r = outcomeOf({
    upstreamAccepted: false, movedBy: 0, quantity: 1,
    upstreamMessage: "Pledge balance upstream rejected (502)",
  });
  assert.equal(r.status, "failed");
  assert.match(r.reason!, /upstream rejected \(502\)/);
});

test("a refusal with no message still reads as a refusal", () => {
  const r = outcomeOf({ upstreamAccepted: false, movedBy: 0, quantity: 1, upstreamMessage: null });
  assert.equal(r.status, "failed");
  assert.match(r.reason!, /did not accept/);
  assert.doesNotMatch(r.reason!, /:/);
});

test("a message is ignored once the holdings have moved", () => {
  /* The holdings are the evidence. A stale message must not turn an applied
     lock into a failure. */
  assert.equal(
    outcomeOf({ upstreamAccepted: true, movedBy: 1, quantity: 1, upstreamMessage: "whatever" }).status,
    "confirmed",
  );
});

test("queued reads as queued, not as a stalled pledge", () => {
  /* An accepted hold is SENT on securities_settlement_queue and the balance
     moves later. "the holdings have not moved" reads as a fault and gets
     escalated; "queued at the CSD" gets waited on, which is correct. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 0, quantity: 2,
    upstreamMessage: "Pledge balance instruction sent successfully",
    csdStatus: "SENT",
  });
  assert.equal(r.status, "unconfirmed");
  assert.match(r.reason!, /queued at the CSD/);
});

test("a queued instruction that has partly moved reports the shortfall", () => {
  /* Once the balance starts moving, the number is the more useful fact. */
  const r = outcomeOf({ upstreamAccepted: true, movedBy: 1, quantity: 2, csdStatus: "SENT" });
  assert.match(r.reason!, /1 of 2/);
});

test("SENT never turns an applied lock into a wait", () => {
  assert.equal(
    outcomeOf({ upstreamAccepted: true, movedBy: 2, quantity: 2, csdStatus: "SENT" }).status,
    "confirmed",
  );
});

test("SENT does not soften a refusal", () => {
  /* Belt and braces: a refusal ends it before the queue branch is reached. */
  assert.equal(
    outcomeOf({ upstreamAccepted: false, movedBy: 0, quantity: 2, csdStatus: "SENT" }).status,
    "failed",
  );
});

test("an unknown CSD status falls back to the plain shortfall", () => {
  /* Their full status list is still outstanding. Anything we do not know is
     not asserted to mean queued. */
  const r = outcomeOf({ upstreamAccepted: true, movedBy: 0, quantity: 2, csdStatus: "REJECTED_LATER" });
  assert.doesNotMatch(r.reason!, /queued/);
  assert.match(r.reason!, /0 of 2/);
});

// ── the shares left the account ─────────────────────────────────────────

/**
 * 5 Dec 2026, the first pledge DSE's UAT applied. A hold for 2 VODA left
 * pledgedBalance at 0 and took totalBalance from 18 to 16 — exactly the
 * quantity, exactly the security. Either their pledge moves shares to the
 * pledgee rather than flagging them in place, or something else emptied the
 * account at the same moment. Until DSE says which, neither reading may
 * confirm a pledge.
 */

test("shares leaving the account is not confirmation", () => {
  /* A settling sale also takes shares out. Confirming on this mints against
     a sale, which is the unbacked-token case the whole design exists to
     prevent. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 0, quantity: 2, action: "hold",
    csdStatus: "SENT", totalFellBy: 2, freeFellBy: 2,
  });
  assert.notEqual(r.status, "confirmed");
});

test("but it says so, instead of reporting nothing happened", () => {
  /* "queued, not applied yet" would be a lie here: something plainly
     happened. A desk reading that waits for a lock that has already had its
     shares taken somewhere nobody has looked. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 0, quantity: 2, action: "hold",
    csdStatus: "SENT", totalFellBy: 2, freeFellBy: 2,
  });
  assert.match(r.reason!, /2 left the account against a pledge of 2/);
  assert.match(r.reason!, /before issuing against this/);
  assert.doesNotMatch(r.reason!, /queued/);
});

test("a pledged balance that did move wins over the total falling", () => {
  /* If their model is the documented one after all, that is the answer and
     the total is a side effect. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 2, quantity: 2, action: "hold",
    totalFellBy: 2, freeFellBy: 2,
  });
  assert.equal(r.status, "confirmed");
});

test("a total that fell short of the quantity is not the same signal", () => {
  /* One share of a two-share pledge leaving is not the pattern; it is some
     other movement, and should read as the ordinary not-applied case. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 0, quantity: 2, action: "hold",
    csdStatus: "SENT", totalFellBy: 1,
  });
  assert.match(r.reason!, /queued at the CSD/);
});

test("no before-figure is not a total that held steady", () => {
  /* Rows written before was_total existed. Null must not read as zero and
     silently route them into the ordinary branch as if nothing moved —
     which it does here, but only because there is genuinely nothing to say. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 0, quantity: 2, action: "hold",
    csdStatus: "SENT", totalFellBy: null,
  });
  assert.doesNotMatch(r.reason!, /left the account/);
});

test("a release is not read as shares leaving", () => {
  /* A release moves shares back; the balances move the other way and this
     check does not apply to it. */
  const r = outcomeOf({
    upstreamAccepted: true, movedBy: 0, quantity: 2, action: "release",
    csdStatus: "SENT", totalFellBy: 2,
  });
  assert.doesNotMatch(r.reason!, /left the account/);
});

test("a refusal still ends it, whatever the balances did", () => {
  assert.equal(
    outcomeOf({
      upstreamAccepted: false, movedBy: 0, quantity: 2, action: "hold", totalFellBy: 2,
    }).status,
    "failed",
  );
});
