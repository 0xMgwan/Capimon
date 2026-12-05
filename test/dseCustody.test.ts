import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cdsAccount, pledgeQuantityFor, DseCustodyError, upstreamVerdict, parseCsdReply,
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

// ── the CSD's reply, nested as a string inside theirs ───────────────────

/* Captured verbatim from the first accepted hold, 5 Dec 2026. CRLFs and the
   string-in-JSON are theirs, not a transcription artefact. */
const ACCEPTED_UPSTREAM = {
  action: "BALANCE",
  accepted: true,
  upstream: "{\r\n  \"error\" : false,\r\n  \"success\" : true,\r\n  \"statusCode\" : \"600\",\r\n"
    + "  \"message\" : \"Pledge balance instruction sent successfully\",\r\n"
    + "  \"timestamp\" : \"2026-12-05T15:39:22.175Z\",\r\n  \"data\" : {\r\n"
    + "    \"success\" : true,\r\n    \"transaction_id\" : \"20261205153920791GIO\",\r\n"
    + "    \"processing_id\" : \"1688169\",\r\n    \"security_isin\" : \"TZ1996102715\",\r\n"
    + "    \"security_desc\" : \"VODA\",\r\n    \"quantity\" : 2,\r\n"
    + "    \"broker_code\" : \"B21/C\",\r\n    \"csd_account\" : \"769401\",\r\n"
    + "    \"pledgee_bpid\" : \"914877\",\r\n    \"operation_type\" : \"BALANCE\",\r\n"
    + "    \"status\" : \"SENT\",\r\n    \"queue_name\" : \"securities_settlement_queue\",\r\n"
    + "    \"processed_at\" : \"2026-12-05T15:39:22.1753497\",\r\n    \"error_message\" : null\r\n  }\r\n}",
};

test("the CSD's references are read out of the nested string", () => {
  /* The exchange's requestId names our call to the exchange. These name the
     instruction queued behind it, and are the only thing DSE can look up. */
  const r = parseCsdReply(ACCEPTED_UPSTREAM.upstream);
  assert.equal(r.transactionId, "20261205153920791GIO");
  assert.equal(r.processingId, "1688169");
  assert.equal(r.statusCode, "600");
  assert.equal(r.queueName, "securities_settlement_queue");
  assert.equal(r.errorMessage, null);
});

test("an accepted hold reports SENT, which is queued and not a lock", () => {
  /* The distinction the whole confirmation design rests on. The first hold
     we placed sat on this queue for minutes with the pledged balance at 0. */
  assert.equal(parseCsdReply(ACCEPTED_UPSTREAM.upstream).status, "SENT");
});

test("the accepted envelope still verdicts true", () => {
  /* `accepted` is present on this path, so it leads; the 600 is the CSD's
     own code and is not a 2000, which the code branch would read as a no. */
  assert.equal(upstreamVerdict(ACCEPTED_UPSTREAM).accepted, true);
});

test("the CSD's message beats the exchange's on the accepted path", () => {
  /* "Pledge instruction accepted" is true of every call that reaches them.
     "Pledge balance instruction sent successfully" says what happened. */
  const r = parseCsdReply(ACCEPTED_UPSTREAM.upstream);
  assert.match(r.message!, /sent successfully/);
});

test("unparseable, absent and non-JSON replies are nulls, never a throw", () => {
  /* A reference we failed to parse is worth less than a pledge we refused
     to record. */
  for (const bad of [undefined, null, "", "   ", "not json", "[1,2]", 42, {}]) {
    const r = parseCsdReply(bad);
    assert.equal(r.transactionId, null);
    assert.equal(r.status, null);
  }
});

test("an already-parsed object is accepted as well as a string", () => {
  /* Should the exchange ever stop double-encoding, this keeps working. */
  const r = parseCsdReply(JSON.parse(ACCEPTED_UPSTREAM.upstream));
  assert.equal(r.transactionId, "20261205153920791GIO");
});

test("a numeric processing_id is still a reference", () => {
  /* It arrives quoted today. Unquoted it must not vanish. */
  const r = parseCsdReply({ statusCode: 600, data: { processing_id: 1688169, status: "SENT" } });
  assert.equal(r.processingId, "1688169");
  assert.equal(r.statusCode, "600");
});

test("the rejected path has no nested reply and that is not an error", () => {
  /* 30 Nov: upstream was { code, message, timestamp } with no `upstream`. */
  const rejected = { code: "6001", message: "Pledge balance upstream rejected (502)" };
  assert.equal(upstreamVerdict(rejected).accepted, false);
  assert.equal(parseCsdReply((rejected as Record<string, unknown>).upstream).status, null);
});

test("the accounts arrive at the CSD swapped, and we do not correct for it", () => {
  /*
   * We send brokerCode 769401 / csdAccount B21/C; the CSD echoes
   * broker_code B21/C / csd_account 769401. The exchange swaps them, which
   * is why the guide and the email could not be reconciled by reading.
   *
   * This test exists to stop someone "fixing" the mapping to match either
   * the guide or holdings/by-cds. If it ever fails because DSE straightened
   * their own layer, the two lines in instruct() are what change.
   */
  const d = JSON.parse(ACCEPTED_UPSTREAM.upstream).data;
  assert.equal(d.broker_code, "B21/C");
  assert.equal(d.csd_account, "769401");
});
