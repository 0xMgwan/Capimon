import { test } from "node:test";
import assert from "node:assert/strict";
import { throttleReason, APPLY_LIMITS } from "../src/lib/partners";

/**
 * How much a public form will take before it asks you to wait.
 *
 * /api/partner/register is unauthenticated by design — somebody without a
 * key has to be able to ask for one — so the only thing between it and a
 * loop is this. It grants nothing now, so the thing being defended is a
 * person's review queue rather than access.
 */

const at = (ipLastHour: number, emailLastDay: number) =>
  throttleReason({ ipLastHour, emailLastDay });

test("a first application is never refused", () => {
  assert.equal(at(0, 0), null);
});

test("a real company filing once more is not refused", () => {
  /* Someone who double-clicks, or whose first attempt looked like it
     failed, must still get through. The limit is for loops. */
  assert.equal(at(1, 1), null);
  assert.equal(at(2, 2), null);
});

test("the fourth from one address in an hour waits", () => {
  const r = at(APPLY_LIMITS.perIpPerHour, 0);
  assert.ok(r);
  assert.match(r!, /try again in an hour/i);
});

test("the fourth from one email in a day is told it is already filed", () => {
  /* Deliberately a different message: this application is already on the
     desk, so chasing it is the way through, not waiting an hour. */
  const r = at(0, APPLY_LIMITS.perEmailPerDay);
  assert.ok(r);
  assert.match(r!, /already have an application/i);
  assert.doesNotMatch(r!, /try again in an hour/i);
});

test("the email limit is reported ahead of the address limit", () => {
  /* When both are hit, the useful sentence is the one that says the
     application exists — telling them to wait an hour would send them back
     to file a fourth. */
  const r = at(99, 99);
  assert.match(r!, /already have an application/i);
});

test("being over the limit keeps refusing, not just exactly at it", () => {
  assert.ok(at(APPLY_LIMITS.perIpPerHour + 10, 0));
  assert.ok(at(0, APPLY_LIMITS.perEmailPerDay + 10));
});

test("no refusal explains itself with a number", () => {
  /* Publishing the threshold tells someone trying to get round it exactly
     how long to sleep between calls. */
  for (const r of [at(99, 0), at(0, 99)]) {
    assert.doesNotMatch(r!, new RegExp(String(APPLY_LIMITS.perIpPerHour)));
  }
});

test("the limits stay generous enough not to catch real traffic", () => {
  /* A guard on the constants themselves: tightening these to 1 would make
     a double-click a refusal, which is a worse failure than the spam. */
  assert.ok(APPLY_LIMITS.perIpPerHour >= 3);
  assert.ok(APPLY_LIMITS.perEmailPerDay >= 3);
});
