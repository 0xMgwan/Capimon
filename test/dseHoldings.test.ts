import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergePledges, parseHoldings, parsePledgeHoldings,
} from "../src/lib/dseCustody";

/**
 * The holdings mapping, against what UAT actually returns.
 *
 * The guide documents the pledge endpoints field by field and the holdings
 * response not at all, so the field names here were a guess until the
 * service came up on 30 Nov 2026 and answered for test account 769401. The
 * rows below are that answer, trimmed. Getting this wrong is quiet: every
 * row fails to name its security, every row is dropped, and the account
 * reads as holding nothing — indistinguishable from every pledge having
 * been released.
 */

const UAT = [
  {
    csdAccount: "769401", securityName: "AFRIPRISE", securityId: "AFRIPRISE",
    brokerName: "KADOO SECURITIES COMPANY LIMITED", balanceType: "SHARES",
    totalBalance: 10, freeBalance: 10, pledgedBalance: 0,
    reservedBalance: 0, pendingSale: 0, pendingBuy: 0,
    minPriceLimit: 340.0, maxPriceLimit: 460.0,
  },
  {
    csdAccount: "769401", securityName: "TOL", securityId: "TOL",
    brokerName: "KADOO SECURITIES COMPANY LIMITED", balanceType: "SHARES",
    totalBalance: 120, freeBalance: 120, pledgedBalance: 0,
    reservedBalance: 0, pendingSale: 0, pendingBuy: 0,
    minPriceLimit: 106.25, maxPriceLimit: 143.75,
  },
  {
    csdAccount: "769401", securityName: "VODA", securityId: "VODA",
    brokerName: "KADOO SECURITIES COMPANY LIMITED", balanceType: "SHARES",
    totalBalance: 18, freeBalance: 18, pledgedBalance: 0,
    reservedBalance: 0, pendingSale: 0, pendingBuy: 0,
    minPriceLimit: 807.5, maxPriceLimit: 892.5,
  },
];

test("a real UAT response yields three named holdings", () => {
  const h = parseHoldings(UAT);
  assert.deepEqual(h.map((x) => x.symbol), ["AFRIPRISE", "TOL", "VODA"]);
  assert.equal(h[1].totalBalance, 120);
  assert.equal(h[1].freeBalance, 120);
  assert.equal(h[2].maxPriceLimit, 892.5);
  assert.equal(h[0].brokerName, "KADOO SECURITIES COMPANY LIMITED");
});

test("nothing is pledged on the test account yet", () => {
  /* The baseline the first end-to-end pledge is measured against: if this
     ever reads non-zero before the hold, movedBy is computed off a stale
     figure. */
  assert.ok(parseHoldings(UAT).every((h) => h.pledgedBalance === 0));
});

test("the field the guide implied would have dropped every row", () => {
  /* securityCode / security / symbol appear in none of the live rows. Before
     this, the three above parsed to "" and were filtered out, so a funded
     account reported as empty. */
  const guessedOnly = UAT.map(({ securityId, securityName, ...rest }) => rest);
  assert.deepEqual(parseHoldings(guessedOnly), []);
});

test("securityName alone still names the holding", () => {
  /* Last resort, since the two are identical in every live row. Better a
     ticker read from the display name than an account reported empty. */
  const noId = UAT.map(({ securityId, ...rest }) => rest);
  assert.deepEqual(parseHoldings(noId).map((x) => x.symbol), ["AFRIPRISE", "TOL", "VODA"]);
});

test("a non-share balance is dropped, not counted as shares", () => {
  /* A bond's balances are a nominal amount. Pledging 1,000,000 "shares" of
     one against a token issue would be a 1,000,000-share instruction. */
  const withBond = [...UAT, {
    csdAccount: "769401", securityId: "TBOND2031", balanceType: "NOMINAL",
    totalBalance: 1_000_000, freeBalance: 1_000_000, pledgedBalance: 0,
  }];
  assert.equal(parseHoldings(withBond).length, 3);
  assert.ok(!parseHoldings(withBond).some((h) => h.symbol === "TBOND2031"));
});

test("a row with no balanceType is kept", () => {
  /* The field is undocumented, so its absence must not empty the book. */
  const noType = UAT.map(({ balanceType, ...rest }) => rest);
  assert.equal(parseHoldings(noType).length, 3);
});

test("a missing price band is null, not zero", () => {
  /* Zero is a price. A band of 0 to 0 would reject every order. */
  const noBand = [{ securityId: "CRDB", balanceType: "SHARES", totalBalance: 5 }];
  const [h] = parseHoldings(noBand);
  assert.equal(h.minPriceLimit, null);
  assert.equal(h.maxPriceLimit, null);
  assert.equal(h.totalBalance, 5);
});

test("a string quantity is still a number", () => {
  /* Their JSON sends numbers, but the gateway has reshaped responses before. */
  const [h] = parseHoldings([
    { securityId: "nmb", balanceType: "SHARES", totalBalance: "40", freeBalance: "40" },
  ]);
  assert.equal(h.symbol, "NMB");
  assert.equal(h.totalBalance, 40);
});

/* ------------------------------------------------- pledge/holdings -- */

/**
 * `GET /stakeholder/api/v1/pledge/holdings?cdsAccount=` — the endpoint DSE
 * gave us on 11 Dec 2026, and the only one that reports a lock.
 *
 * PROD is their own response for the 22 AFRIPRISE shares they pledged by
 * hand, pasted into WhatsApp. UAT is what the same call returns for the
 * same account against our environment. Both are kept verbatim: the field
 * names differ from the trading endpoint's for the same quantities, which
 * is exactly the kind of difference that was silently read as zero for a
 * fortnight.
 */
const PLEDGE_PROD = [
  {
    freeBalance: 0, totalBalance: 0, pledgeBalance: 22,
    broker: "B21/C", brokerCode: "B21/C", instrument: "AFRIPRISE",
  },
];

const PLEDGE_UAT = [
  {
    freeBalance: 120, totalBalance: 120, pledgeBalance: 0,
    broker: "B21/C", brokerCode: "B21/C", instrument: "TOL",
  },
  {
    freeBalance: 62, totalBalance: 62, pledgeBalance: 0,
    broker: "B21/C", brokerCode: "B21/C", instrument: "VODA",
  },
];

test("a pledge row names its security through `instrument`", () => {
  const [a] = parsePledgeHoldings(PLEDGE_PROD);
  assert.equal(a.symbol, "AFRIPRISE");
  assert.equal(a.pledgeBalance, 22);
});

test("`pledgeBalance` is read, not the trading endpoint's `pledgedBalance`", () => {
  /* Reading the wrong name here returns 0 — a lock reported as absent,
     which is the direction that lets a pledged share be sold. */
  const [a] = parsePledgeHoldings(PLEDGE_PROD);
  assert.notEqual(a.pledgeBalance, 0);
});

test("a fully pledged holding reports no free float", () => {
  const [a] = parsePledgeHoldings(PLEDGE_PROD);
  assert.equal(a.freeBalance, 0);
  /* totalBalance excludes the pledged shares: 22 held, total 0. */
  assert.equal(a.totalBalance, 0);
});

test("an unpledged account reports every security at zero pledged", () => {
  const rows = parsePledgeHoldings(PLEDGE_UAT);
  assert.deepEqual(rows.map((r) => r.symbol), ["TOL", "VODA"]);
  assert.ok(rows.every((r) => r.pledgeBalance === 0));
});

test("the pledge figure overlays the matching trading row", () => {
  const trading = parseHoldings(UAT);
  const merged = mergePledges(trading, parsePledgeHoldings([
    { freeBalance: 16, totalBalance: 16, pledgeBalance: 2, instrument: "VODA" },
  ]));
  const voda = merged.find((h) => h.symbol === "VODA");
  assert.equal(voda?.pledgedBalance, 2);
  /* The trading row's own richness survives the overlay. */
  assert.equal(voda?.brokerName, "KADOO SECURITIES COMPANY LIMITED");
});

test("a security only in the pledge response is still a holding", () => {
  /*
   * The AFRIPRISE case. trading/holdings/by-cds drops a holding whose
   * shares are entirely pledged, so the merge has to carry it through from
   * the pledge side or the lock disappears from the oversight view and the
   * position reads as sold.
   */
  const merged = mergePledges([], parsePledgeHoldings(PLEDGE_PROD));
  assert.equal(merged.length, 1);
  assert.equal(merged[0].symbol, "AFRIPRISE");
  assert.equal(merged[0].pledgedBalance, 22);
});

test("merging keeps trading rows that have no pledge row", () => {
  const trading = parseHoldings(UAT);
  const merged = mergePledges(trading, []);
  assert.deepEqual(
    merged.map((h) => h.symbol).sort(),
    trading.map((h) => h.symbol).sort(),
  );
});
