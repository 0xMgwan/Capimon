import { test } from "node:test";
import assert from "node:assert/strict";
import { logNotice } from "../src/lib/db";

/**
 * Which Postgres notices reach the log.
 *
 * The schema is created on first use, so every cold start re-issues ~100
 * `create ... if not exists` statements and Postgres narrates each one it
 * skips. postgres.js prints those by default, and one request on a fresh
 * instance produced a hundred lines of "already exists, skipping" — enough
 * that production logs were useless for tracing anything else.
 *
 * The fix must stay narrow. Silencing the channel outright would trade a
 * loud log for a blind one.
 */

const captured = (n: Record<string, unknown>): string[] => {
  const out: string[] = [];
  const real = console.warn;
  console.warn = (...a: unknown[]) => { out.push(a.join(" ")); };
  try { logNotice(n); } finally { console.warn = real; }
  return out;
};

test("the duplicate-object notices migrate() provokes are dropped", () => {
  for (const code of ["42P07", "42P06", "42710", "42701"]) {
    assert.deepEqual(
      captured({ severity: "NOTICE", code, message: 'relation "x_idx" already exists, skipping' }),
      [], `${code} should not be logged`);
  }
});

test("the exact line that flooded production is gone", () => {
  assert.deepEqual(captured({
    severity_local: "NOTICE", severity: "NOTICE", code: "42P07",
    message: 'relation "deposits_status_idx" already exists, skipping',
    file: "index.c", line: "884", routine: "index_create",
  }), []);
});

test("anything else still prints", () => {
  /* A truncated identifier or a deprecated cast is worth seeing. The point
     was never to stop hearing from Postgres. */
  const out = captured({
    severity: "WARNING", code: "42622",
    message: "identifier will be truncated",
  });
  assert.equal(out.length, 1);
  assert.match(out[0], /42622/);
  assert.match(out[0], /truncated/);
});

test("a notice with no code is printed, not swallowed", () => {
  /* Unknown shape means unknown importance, and the safe default for
     something we cannot classify is to show it. */
  assert.equal(captured({ message: "something unusual" }).length, 1);
});

test("a malformed notice does not throw", () => {
  /* This runs inside the driver on every notice. Throwing here would turn a
     log line into a failed query. */
  for (const bad of [{}, { code: null }, { severity: 1 }]) {
    assert.doesNotThrow(() => captured(bad as Record<string, unknown>));
  }
});

test("a duplicate code is dropped even without a message", () => {
  assert.deepEqual(captured({ code: "42P07" }), []);
});
