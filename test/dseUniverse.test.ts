import { test } from "node:test";
import assert from "node:assert/strict";
import { unionUniverse } from "../src/lib/dse";

/**
 * The market board's symbol list.
 *
 * DSE publishes no "list the market" endpoint; the only one that enumerates
 * anything is the live session feed, which answers "No data available.."
 * outside a session. Deriving the board from it alone meant the board was
 * empty every night, every weekend and every holiday — checked against
 * production on 11 Dec 2026, which returned 0 securities while the history
 * endpoint had closes for all five.
 */

test("a security CAPX lists appears even when the exchange says nothing", () => {
  /* The case that was broken: no live feed, board must not be empty. */
  assert.deepEqual(unionUniverse(["CRDB", "VODA"], []), ["CRDB", "VODA"]);
});

test("the exchange's list appears even when CAPX lists nothing", () => {
  assert.deepEqual(unionUniverse([], ["TOL", "AFRIPRISE"]), ["AFRIPRISE", "TOL"]);
});

test("both sources are merged without duplicating the overlap", () => {
  assert.deepEqual(
    unionUniverse(["CRDB", "VODA"], ["VODA", "TOL"]),
    ["CRDB", "TOL", "VODA"],
  );
});

test("symbols are matched case-insensitively, not duplicated by case", () => {
  assert.deepEqual(unionUniverse(["crdb"], ["CRDB"]), ["CRDB"]);
});

test("whitespace and empty entries are dropped, not carried as symbols", () => {
  assert.deepEqual(unionUniverse([" tol ", "", "  "], []), ["TOL"]);
});

test("both sources empty is the only case that yields an empty board", () => {
  assert.deepEqual(unionUniverse([], []), []);
});
