import { test } from "node:test";
import assert from "node:assert/strict";
import { depositTransfers } from "../src/lib/shareDeposits";
import { ASSETS, USDC_BASE } from "../src/lib/assets";

/**
 * Which Transfer logs count as somebody depositing shares.
 *
 * The treasury receives shares on every customer buy, from a pool, in a
 * perfectly genuine Transfer log. If those counted, anybody could paste a
 * buy's hash and be credited shares another customer paid for. Every case
 * below is a way that would happen, or the one way it should.
 */

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TREASURY = "0x1111111111111111111111111111111111111111";
const HOLDER = "0x2222222222222222222222222222222222222222";
const POOL = "0x3333333333333333333333333333333333333333";
const AAPL = ASSETS.find((a) => a.ticker === "AAPL")!;
const NVDA = ASSETS.find((a) => a.ticker === "NVDA")!;

const topic = (a: string) => `0x${a.slice(2).padStart(64, "0")}` as `0x${string}`;
const log = (token: string, from: string, to: string, amount: bigint) => ({
  address: token as `0x${string}`,
  topics: [TRANSFER, topic(from), topic(to)] as [`0x${string}`, ...`0x${string}`[]],
  data: `0x${amount.toString(16).padStart(64, "0")}` as `0x${string}`,
});

test("a holder sending a US share straight to the treasury is a deposit", () => {
  const r = depositTransfers({ logs: [log(AAPL.token, HOLDER, TREASURY, 5n)],
    treasury: TREASURY, signer: HOLDER });
  assert.equal(r.length, 1);
  assert.equal(r[0].asset.symbol, AAPL.symbol);
  assert.equal(r[0].raw, 5n);
  assert.equal(r[0].from, HOLDER);
});

test("a pool paying the treasury out of a swap is never a deposit", () => {
  // The exact shape of every customer buy: the pool sends the share to the treasury.
  const r = depositTransfers({ logs: [log(AAPL.token, POOL, TREASURY, 5n)],
    treasury: TREASURY, signer: HOLDER });
  assert.deepEqual(r, [], "a buy's hash must not credit anyone shares");
});

test("a transaction the treasury signed is never a deposit, whatever it carries", () => {
  const r = depositTransfers({ logs: [log(AAPL.token, TREASURY, TREASURY, 5n)],
    treasury: TREASURY, signer: TREASURY });
  assert.deepEqual(r, []);
});

test("shares sent somewhere other than the treasury are ignored", () => {
  const r = depositTransfers({ logs: [log(AAPL.token, HOLDER, POOL, 5n)],
    treasury: TREASURY, signer: HOLDER });
  assert.deepEqual(r, []);
});

test("a token that is not a listed US share is ignored, USDC included", () => {
  const r = depositTransfers({ logs: [log(USDC_BASE, HOLDER, TREASURY, 5n)],
    treasury: TREASURY, signer: HOLDER });
  assert.deepEqual(r, []);
});

test("two transfers of one share in one transaction are summed, not double-counted apart", () => {
  const r = depositTransfers({
    logs: [log(AAPL.token, HOLDER, TREASURY, 3n), log(AAPL.token, HOLDER, TREASURY, 4n)],
    treasury: TREASURY, signer: HOLDER });
  assert.equal(r.length, 1);
  assert.equal(r[0].raw, 7n);
});

test("two different shares come back separately, so the caller can refuse the mix", () => {
  const r = depositTransfers({
    logs: [log(AAPL.token, HOLDER, TREASURY, 3n), log(NVDA.token, HOLDER, TREASURY, 4n)],
    treasury: TREASURY, signer: HOLDER });
  assert.equal(r.length, 2);
});

test("address case does not decide anything", () => {
  const r = depositTransfers({
    logs: [log(AAPL.token.toUpperCase().replace("0X", "0x"), HOLDER, TREASURY, 1n)],
    treasury: TREASURY.toUpperCase().replace("0X", "0x"), signer: HOLDER.toUpperCase().replace("0X", "0x") });
  assert.equal(r.length, 1);
});

test("a zero-amount transfer credits nothing", () => {
  const r = depositTransfers({ logs: [log(AAPL.token, HOLDER, TREASURY, 0n)],
    treasury: TREASURY, signer: HOLDER });
  assert.deepEqual(r, []);
});
