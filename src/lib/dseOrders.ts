import "server-only";
import { db, migrate } from "./db";
import { balanceOf, recordTrade } from "./ledger";
import { assertSolvent } from "./solvency";
import { notify } from "./notify";
import { dseMarket, quoteBuyTzs, quoteSellQty, sellQtyOrAll } from "./dseTrading";
import { MAX_COVER_SESSIONS } from "./dseDepth";
import { kycRefusal, type SessionUser } from "./auth";

/**
 * Placing an order in a tokenised DSE share, in one place.
 *
 * This used to live inside the route handler, which was fine while a person
 * pressing a button was the only way an order could happen. A recurring buy
 * is the second way, and it has to pass through exactly the same refusals —
 * the halt, the KYC gate, the solvency check, the inventory ceiling. A
 * scheduled order that skipped any of them would be a hole in the invariant
 * the desk exists to protect, opened for the convenience of a cron job.
 *
 * So the rules live here and both callers use them. The route turns the
 * result into a response; the scheduler turns it into a retry or a notice.
 */
export type OrderRefusal = {
  ok: false;
  code: string;
  error: string;
  /** What the HTTP route should answer with. */
  status: number;
  /** Set when the order row exists but execution failed after it was written. */
  orderId?: string;
  note?: string;
};

export type OrderDone = {
  ok: true;
  orderId: string;
  qty: number;
  tzs: number;
  price: number;
  fee: number;
  feeBps: number;
};

export async function placeSecurityOrder(
  user: SessionUser,
  input: {
    security: string; side: "buy" | "sell"; amount: number;
    /**
     * The facility's terms, set only by the liquidity subsystem.
     *
     * A provider's order is otherwise an ordinary order in every respect, and
     * these two are the whole of the difference: they acquire at a discount to
     * the mark, which is what they earn for standing ready, and they are not
     * charged the platform fee — a fee on both legs of a round trip would take
     * five percent to pay them one.
     *
     * Never reachable from a request. The route that places customer orders
     * does not pass it and cannot be made to.
     */
    facility?: { discountBps: number };
  },
): Promise<OrderDone | OrderRefusal> {
  const { side, amount } = input;
  const bad = (error: string, code = "bad_request", status = 400): OrderRefusal =>
    ({ ok: false, code, error, status });

  if (!(amount > 0)) return bad("Amount must be greater than zero.");

  const market = await dseMarket(input.security);
  if (!market) return bad("That security is not listed on CAPX.", "unknown_security");
  const SEC = market.symbol;

  if (!market.tradable) {
    return bad(market.haltReason ?? `${SEC} is not tradable right now.`, "market_halted", 503);
  }

  /*
   * A venue that does not buy back yet. A tokenised IPO can be subscribed to
   * and not sold until allocation completes, and accepting a sell would credit
   * shillings for something CAPX cannot turn back into money.
   */
  if (side === "sell" && market.buyOnly) {
    return bad(
      `${SEC} cannot be sold yet. ${market.issuer ?? "The issuer"} opens selling once the offer closes and allocation completes.`,
      "sell_closed", 409);
  }

  /*
   * Verification gates both sides.
   *
   * It used to gate buys only, so an unverified account could still close a
   * position — the reasoning being that nobody should be trapped in a
   * holding they are trying to exit. CAPX's decision is that an unverified
   * account transacts in neither direction: a sale moves money out of the
   * platform just as a withdrawal does, and the identity behind it has not
   * been established.
   *
   * The consequence is real and accepted: an account whose verification is
   * revoked or expires cannot sell until it is approved again. That makes
   * the review queue a dependency for existing customers, not only new
   * ones.
   */
  const refusal = kycRefusal(user, side === "buy" ? "buy" : "sell");
  if (refusal) return { ok: false, ...refusal, status: 403 };

  if (side === "buy") {

    /*
     * Gate buys, never sells — a sell returns shares and can only improve
     * backing, so blocking it would trap a customer behind a shortfall they
     * are trying to exit.
     */
    try {
      await assertSolvent();
    } catch (e) {
      return bad(e instanceof Error ? e.message : "Trading is paused.", "trading_paused", 503);
    }
  }

  /*
   * A sell that would leave dust takes the rest with it: selling by a shilling
   * amount almost never lands on a round number of shares.
   */
  const held = side === "sell" ? await balanceOf(user.id, SEC) : 0;

  /*
   * The facility buys below the mark and sells at it.
   *
   * That spread is the provider's entire compensation, and it is applied to
   * the acquisition only: a discount on the way out as well would hand it
   * straight back. The shares come from CAPX's own unallocated inventory, so
   * the cost of the discount falls on CAPX and never on a customer's backing
   * — the number of shares owed to clients is unchanged by it.
   */
  const facilityPrice = input.facility && side === "buy"
    ? market.price * (1 - input.facility.discountBps / 10_000)
    : market.price;
  const facilityFeeBps = input.facility ? 0 : undefined;

  const quote = side === "buy"
    ? quoteBuyTzs(facilityPrice, amount, facilityFeeBps)                       // amount is shillings
    : quoteSellQty(facilityPrice, sellQtyOrAll(amount, held), facilityFeeBps); // amount is shares

  if (!(quote.qty > 0)) {
    return bad(side === "buy"
      ? `That is not enough to buy a fraction of a share at ${market.price.toLocaleString()} TZS.`
      : "That quantity rounds to nothing.");
  }

  if (side === "buy") {
    const tzs = await balanceOf(user.id, "TZS");
    if (quote.tzs > tzs) {
      return bad(`Your balance is ${Math.floor(tzs).toLocaleString()} TZS.`, "insufficient_balance");
    }
    /*
     * Never sell a share the treasury does not hold. Availability is custody
     * minus what clients are already owed, read from the chain rather than
     * from our own sales record — the ledger cannot vouch for itself.
     */
    if (quote.qty > market.availableShares) {
      return bad(
        `Only ${market.availableShares} ${SEC} ${market.availableShares === 1 ? "share is" : "shares are"} available. ` +
        `The rest of the custody position is already spoken for.`,
        "insufficient_inventory");
    }
    /*
     * And never more than the exchange could sell back.
     *
     * Inventory says whether CAPX holds the share. This says whether the
     * position could be turned into shillings if the people holding it asked
     * — which is a different question and, on most of the DSE board, the one
     * that binds first. A book larger than the exchange trades is not exited
     * at the mark; it is exited by moving the mark, which makes every figure
     * derived from it wrong at exactly the moment they matter.
     *
     * The facility is exempt. A provider buying inventory is the release
     * valve for a drain, they have agreed in advance to warehouse the
     * position, and refusing them here would have the cap cause the squeeze
     * it exists to prevent — the same reason facility orders pay no platform
     * fee rather than being charged for taking on the problem.
     */
    if (!input.facility
        && market.buyHeadroomShares !== null
        && quote.qty > market.buyHeadroomShares) {
      return bad(
        market.buyHeadroomShares <= 0
          ? `${SEC} is closed to new buys: clients already hold as much as the exchange could ` +
            `sell back within ${MAX_COVER_SESSIONS} sessions. Selling is unaffected.`
          : `Only ${market.buyHeadroomShares} more ${SEC} ` +
            `${market.buyHeadroomShares === 1 ? "share" : "shares"} can be bought right now — ` +
            `beyond that the position would take longer than ${MAX_COVER_SESSIONS} sessions to ` +
            `sell on the exchange. Selling is unaffected.`,
        "depth_cap", 409);
    }
  } else if (quote.qty > held) {
    return bad(`You hold ${held} ${SEC}.`, "insufficient_balance");
  }

  await migrate();
  const sql = db();
  const orders = await sql<{ id: string }[]>`
    insert into capx.orders (user_id, side, symbol, qty, price)
    values (${user.id}, ${side}, ${SEC}, ${quote.qty}, ${quote.price})
    returning id`;
  const orderId = orders[0].id;

  try {
    /*
     * Written as a balanced trade, so it cannot be written wrong.
     *
     * The customer's two legs are exactly what they were. What is new is that
     * CAPX's own side is stated alongside them — the shillings that stay in
     * the float, the fee that was taken, the inventory that changed hands —
     * and the write is refused outright unless every asset nets to zero.
     *
     * A buy: the customer pays `tzs`, of which `fee` becomes fee income and
     * `netTzs` stays in the float, and `qty` shares leave inventory for them.
     * A sell is the same identity read backwards.
     */
    const meta = { orderId, price: quote.price, fee: quote.fee, feeBps: quote.feeBps };

    /*
     * Who filled it.
     *
     * Off by default. Routing changes which account is paid on every trade,
     * and the arithmetic balancing is the most a test without a book can
     * show — so the switch is turned on deliberately, against a real book
     * with a funded provider, rather than by deploying. With it off this is
     * the path the order has always taken and nothing below runs.
     */
    const routed = process.env.ORDER_ROUTING === "on"
      ? await routeOrder({ orderId, side, symbol: SEC, quote })
      : null;

    if (routed) {
      await recordTrade(orderId, routed.map((l) => {
        if (l.party === "house") {
          return { side: "house" as const, account: l.account, asset: l.asset,
            amount: l.amount, ref: l.ref, metadata: meta };
        }
        /*
         * A provider is a customer in the ledger — they hold a balance like
         * anybody else — and their side of the trade is the opposite of the
         * customer's: when the customer buys, the maker sells.
         */
        const isMaker = l.party === "provider";
        return {
          side: "customer" as const,
          userId: isMaker ? l.userId : user.id,
          kind: (isMaker ? (side === "buy" ? "sell" : "buy") : side) as "buy" | "sell",
          asset: l.asset, amount: l.amount, ref: l.ref,
          metadata: l.asset === SEC
            ? { orderId, price: quote.price, currency: "TZS" }
            : meta,
        };
      }));
    } else {
    await recordTrade(orderId, side === "buy"
      ? [
          { side: "customer", userId: user.id, kind: "buy", asset: "TZS",
            amount: -quote.tzs, ref: `${orderId}:cash`, metadata: meta },
          { side: "customer", userId: user.id, kind: "buy", asset: SEC,
            amount: quote.qty, ref: `${orderId}:asset`,
            metadata: { orderId, price: quote.price, currency: "TZS" } },
          { side: "house", account: "fee", asset: "TZS",
            amount: quote.fee, ref: `${orderId}:house-fee`, metadata: meta },
          { side: "house", account: "float", asset: "TZS",
            amount: quote.netTzs, ref: `${orderId}:house-cash`, metadata: meta },
          { side: "house", account: "inventory", asset: SEC,
            amount: -quote.qty, ref: `${orderId}:house-asset`, metadata: meta },
        ]
      : [
          { side: "customer", userId: user.id, kind: "sell", asset: SEC,
            amount: -quote.qty, ref: `${orderId}:asset`,
            metadata: { orderId, price: quote.price, currency: "TZS" } },
          { side: "customer", userId: user.id, kind: "sell", asset: "TZS",
            amount: quote.tzs, ref: `${orderId}:cash`, metadata: meta },
          { side: "house", account: "fee", asset: "TZS",
            amount: quote.fee, ref: `${orderId}:house-fee`, metadata: meta },
          { side: "house", account: "float", asset: "TZS",
            amount: -quote.netTzs, ref: `${orderId}:house-cash`, metadata: meta },
          { side: "house", account: "inventory", asset: SEC,
            amount: quote.qty, ref: `${orderId}:house-asset`, metadata: meta },
        ]);
    }

    await sql`update capx.orders set status = 'settled', settled_at = now() where id = ${orderId}`;

    /*
     * What this trade implies for the chain, recorded once the ledger has
     * made it real.
     *
     * Deliberately after the write and outside it. The ledger entry is what
     * makes the position the customer's, and the customer has already been
     * told so; a classification that threw must not be able to undo that, and
     * a chain that is unreachable is not a reason to refuse a trade that has
     * already happened.
     *
     * Both sides are custodial today — the customer holds a claim with no
     * address, and the maker's tokens sit in a CAPX sub-account — so this
     * records an internal settlement and sends nothing. It starts sending the
     * day a maker arrives with custody of its own, without this line
     * changing.
     */
    void (async () => {
      const { enqueueSettlement } = await import("./settlementQueue");
      const { treasuryAddress } = await import("./treasury");
      /* Both sides are custodied by CAPX: the customer holds a claim, and
         the maker's tokens sit in a CAPX sub-account. One custodian on both
         sides, so this classifies internal and sends nothing. */
      const capx = (() => { try { return treasuryAddress(); } catch { return null; } })();
      const held = { custodian: capx, canSettle: true, reason: null };
      await enqueueSettlement({
        orderId, symbol: SEC, qty: quote.qty, buyer: held, seller: held,
      });
    })().catch(() => { /* the trade stands; the desk shows the gap */ });

    /*
     * The broker's share of the fee just charged.
     *
     * Recorded against the order that produced it, after the trade is
     * settled: the customer's money is the thing that must not be got wrong,
     * and the split is an accounting entry on our own side. It never throws,
     * and it is keyed to the order so a retry cannot pay twice.
     *
     * Never on a facility order, and stated rather than left to follow from
     * the fee being nil.
     *
     * The custodian broker may also be a liquidity provider — FIMCO is both —
     * and on that order the same party would be collecting the broker's share
     * of a fee and the provider's spread for the one transaction. They are
     * paid for different things (custody and the exchange relationship on one
     * hand, standing ready with capital on the other) but not for the same
     * order twice. The broker's fee on a customer's own trade is untouched by
     * this and is where that relationship is actually paid.
     *
     * Written as its own condition so that anyone who later charges a fee on
     * facility orders has to decide about this deliberately, instead of
     * reintroducing a double credit by changing a number somewhere else.
     */
    if (quote.fee > 0 && !input.facility) {
      const { accrueBrokerFee } = await import("./brokerLedger");
      await accrueBrokerFee({ orderId, security: SEC, fee: quote.fee });
    }

    await notify({
      userId: user.id, kind: "trade", ref: `order:${orderId}`, asset: SEC,
      title: `${side === "buy" ? "Bought" : "Sold"} ${quote.qty} ${SEC}`,
      body: `${side === "buy" ? "Cost" : "Proceeds"} ${quote.tzs.toLocaleString()} TZS at ${quote.price.toLocaleString()} TZS a share.`,
    });

    return { ok: true, orderId, ...quote };
  } catch (e) {
    const raw = e instanceof Error ? e.message : "order failed";
    await sql`update capx.orders set status = 'failed', error = ${raw.slice(0, 2000)} where id = ${orderId}`;
    return {
      ok: false, code: "execution_failed", orderId, status: 502,
      error: raw.slice(0, 300),
      note: "Nothing was debited from your balance.",
    };
  }
}

/**
 * Picks the makers who fill an order, and builds the entries for it.
 *
 * Returns null whenever routing cannot produce a complete answer, and the
 * caller then writes the legs it always wrote. That is the important
 * property: this is an improvement on the fill, not a new dependency for the
 * trade. A provider whose terms refuse, an oracle that will not read, an
 * allocation that comes up short — none of them is a reason to fail an order
 * the treasury could have filled on its own.
 *
 * ## Why capacity is converted to shares here
 *
 * `makersFor` answers in the unit of the side: shares a maker can sell, or
 * shillings a maker can buy with. The allocation has to happen in one unit,
 * and shares is the right one, because the legs are written per share and a
 * shilling allocation would have to be converted back — twice, with rounding
 * both ways. So a selling customer's makers have their shillings divided by
 * the price they are filling at.
 */
async function routeOrder(args: {
  orderId: string;
  side: "buy" | "sell";
  symbol: string;
  quote: { qty: number; tzs: number; netTzs: number; fee: number; price: number };
}): Promise<import("./makers").TradeLegSpec[] | null> {
  const { orderId, side, symbol, quote } = args;
  if (!(quote.qty > 0) || !(quote.price > 0)) return null;

  try {
    const { makersFor, allocate, tradeLegs } = await import("./makers");
    const makers = await makersFor(symbol, side);

    /*
     * A provider only sells on the terms they agreed.
     *
     * Their inventory is sellable in principle the moment they hold it, and
     * the scheduled release still checks a price band and a margin floor
     * before parting with it. A customer's order is not a reason to skip
     * those — it would make the routed path a way of getting a sale the
     * scheduled one would have refused.
     */
    const eligible: typeof makers = [];
    if (side === "buy") {
      const { providers, canReleaseTo } = await import("./liquidity");
      const byId = new Map((await providers()).map((p) => [p.id, p]));
      for (const mk of makers) {
        if (mk.kind !== "provider") { eligible.push(mk); continue; }
        const p = byId.get(mk.id);
        if (!p) continue;
        const gate = await canReleaseTo(p, symbol, quote.price).catch(() => ({ ok: false, reason: null }));
        if (gate.ok) eligible.push(mk);
      }
    } else {
      /* Shillings into shares, so the allocation counts one thing. */
      for (const mk of makers) {
        eligible.push(mk.kind === "treasury"
          ? mk
          : { ...mk, capacity: mk.capacity / quote.price });
      }
    }

    const { fills, unfilled } = allocate(eligible, quote.qty);
    /* A partial answer is no answer. Filling most of an order from makers and
       the rest from nowhere would settle the customer short of what they were
       quoted, so the untouched path takes it instead. */
    if (unfilled > 1e-9 || !fills.length) return null;

    return tradeLegs({
      orderId, side, symbol,
      qty: quote.qty, tzs: quote.tzs, netTzs: quote.netTzs, fee: quote.fee,
      fills,
    });
  } catch {
    /* Routing is the optimisation; the trade is the obligation. */
    return null;
  }
}
