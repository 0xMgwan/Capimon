import "server-only";
import { db, dbConfigured, migrate } from "./db";

/**
 * Locking shares at the CSD, and proving it before anything is minted.
 *
 * This is what the custody attestation has been standing in for. FIMCO files
 * a statement saying a quantity is held and locked, a person approves it, and
 * minting is capped at the figure on the form. That was the best available
 * answer while the exchange had no API: the lock was real, but CAPX's
 * evidence of it was a document.
 *
 * A pledge instruction is the same intent made enforceable. It locks a
 * quantity in an investor's CSD account in CAPX's favour, and the holdings
 * enquiry reports the result as `pledgedBalance` — a figure neither CAPX nor
 * the broker writes. So the attestation stops being the authority and becomes
 * the paper trail; the CSD becomes the authority.
 *
 * ## Why a row is written before the instruction is sent
 *
 * The exchange's guide is explicit that a hold or release must not be retried
 * automatically after a timeout, and there is no lookup by our own reference
 * to ask with afterwards. A timeout therefore leaves exactly one way to find
 * out what happened: read the holdings. That only works if something recorded
 * that the attempt was made, so the row goes in first and is updated with
 * whatever comes back. A crash between the two leaves a `sending` row, which
 * is the correct state to find — it says an instruction may be in flight and
 * a person should look, rather than saying nothing at all.
 *
 * ## Two confirmations, and why both
 *
 * `upstream.accepted` is the CSD's own answer, which the exchange's guide
 * calls final. Their email says validation continues inside the CSD after
 * acceptance. Both are recorded, and the status only reaches `confirmed` when
 * the holdings have actually moved. Believing the weaker assurance costs a
 * poll; believing the stronger one, if the email is the accurate half, costs
 * tokens minted against shares nothing locked.
 */

/** The account whose holdings back CAPX's tokens, and the pledgor's broker. */
const INVESTOR_ACCOUNT = (process.env.DSE_CSD_INVESTOR_ACCOUNT ?? "").trim();
/*
 * The broker's safe-custody account, which the instruction calls
 * `csdAccount`. Named here for what it is, because the field it lands in is
 * named for something else — see the note on PledgeRequest.
 */
const CUSTODY_ACCOUNT = (process.env.DSE_CSD_CUSTODY_ACCOUNT ?? "").trim();

export const pledgingConfigured = INVESTOR_ACCOUNT.length > 0 && CUSTODY_ACCOUNT.length > 0;

/**
 * Whether an instruction could actually be sent, as opposed to read.
 *
 * Reading the holdings needs an account to ask about; sending an instruction
 * also needs a BPID to name CAPX as the pledgee. The two are separable and
 * are separated, because the reconciliation is useful on its own — it is the
 * thing that says whether the tokens outstanding are covered, and waiting for
 * a BPID to show it would be withholding the answer over an unrelated blank.
 */
export async function canInstruct(): Promise<{ ok: boolean; reason: string | null }> {
  if (!pledgingConfigured) {
    return { ok: false, reason: "no investor account or safe-custody account is configured" };
  }
  const { DSE_BPID } = await import("./dseCustody");
  if (!DSE_BPID) {
    return { ok: false, reason: "no BPID is configured, so CAPX cannot be named as the pledgee" };
  }
  return { ok: true, reason: null };
}

export type PledgeAction = "hold" | "release";

export type PledgeStatus =
  /** Written, not yet sent. A row left here needs a person. */
  | "sending"
  /** The exchange took it. Not yet evidence of a lock. */
  | "accepted"
  /** The holdings moved by at least the quantity asked for. */
  | "confirmed"
  /** Accepted, and the holdings have not moved yet. Wait, do not resend. */
  | "unconfirmed"
  /** Refused outright, or never reached them. */
  | "failed";

/**
 * What a completed attempt amounts to.
 *
 * Pure, because the ordering of these three checks is the judgement and the
 * calls around it are not. `accepted === false` is a refusal and ends it;
 * `null` means the field was absent, which the exchange's notes say to treat
 * as unconfirmed rather than as a yes.
 */
export function outcomeOf(args: {
  upstreamAccepted: boolean | null;
  movedBy: number;
  quantity: number;
  /** A release moves shares the other way, so the shares-left check is off. */
  action?: PledgeAction;
  /** The CSD's own words, where it gave any. Shown to the desk verbatim. */
  upstreamMessage?: string | null;
  /** The CSD's own status. "SENT" means queued, which is not yet a lock. */
  csdStatus?: string | null;
  /**
   * How far the total and free balances fell, where we know. Positive is a
   * fall. Null means we have no before-figure, which is not zero.
   */
  totalFellBy?: number | null;
  freeFellBy?: number | null;
}): { status: PledgeStatus; reason: string | null } {
  if (args.upstreamAccepted === false) {
    /* Their message where there is one. "Pledge balance upstream rejected
       (502)" tells the desk to wait for the CSD to come back up; "the CSD
       did not accept the instruction" tells them to go looking for a fault
       of ours that isn't there. */
    const said = args.upstreamMessage?.trim();
    return {
      status: "failed",
      reason: said
        ? `the CSD did not accept the instruction: ${said}`
        : "the CSD did not accept the instruction",
    };
  }
  if (args.movedBy >= args.quantity) {
    return { status: "confirmed", reason: null };
  }
  /*
   * Queued is the ordinary case, and saying so is the whole value of this
   * branch. An accepted hold comes back `status: "SENT"` on
   * securities_settlement_queue — the first one we placed sat there for
   * minutes, not seconds. A desk told only "the holdings have not moved"
   * reads a working pledge as a broken one and escalates; told "queued at
   * the CSD", it waits, which is correct.
   */
  const queued = (args.csdStatus ?? "").trim().toUpperCase() === "SENT";

  /*
   * The shares left the account instead of being flagged inside it.
   *
   * On 5 Dec 2026 a hold for 2 VODA left pledgedBalance at 0 and took
   * totalBalance from 18 to 16 — the exact quantity, the exact security.
   * That is consistent with the CSD moving pledged shares to the pledgee
   * rather than marking them in place, which would mean we have been
   * watching the wrong number.
   *
   * It is NOT treated as confirmation. A settling sale also takes shares
   * out of the account, and a pledge is only worth tokenising if the shares
   * went somewhere that answers to us. Confirming on this would mint
   * against a sale. So it stays unconfirmed and says plainly what happened,
   * which is a question for a person and for DSE, not for this function.
   */
  const leftTheAccount = args.action !== "release"
    && args.movedBy <= 0
    && args.totalFellBy !== null && args.totalFellBy !== undefined
    && args.totalFellBy >= args.quantity;

  if (leftTheAccount) {
    return {
      status: "unconfirmed",
      reason: `the pledged balance did not move, but ${args.totalFellBy} `
        + `left the account against a pledge of ${args.quantity} — `
        + `check with DSE where the shares went before issuing against this`,
    };
  }

  return {
    status: "unconfirmed",
    reason: args.upstreamAccepted === null
      ? "the CSD did not say whether it accepted, and the holdings have not moved"
      : queued && args.movedBy <= 0
        ? "queued at the CSD and not applied yet — the pledged balance has not moved"
        : `the CSD accepted it and the holdings have moved by ${args.movedBy} of ${args.quantity}`,
  };
}

export type PledgeRow = {
  id: string;
  security: string;
  action: PledgeAction;
  quantity: number;
  status: PledgeStatus;
  requestId: string | null;
  upstreamAccepted: boolean | null;
  wasPledged: number | null;
  reason: string | null;
  createdAt: string;
  confirmedAt: string | null;
};

/**
 * Places a hold or a release, then checks whether the holdings agree.
 *
 * The quantity is whole shares; `pledgeQuantityFor` is what rounds a
 * fractional book up to one. The `wasPledged` reading is taken *before* the
 * instruction, because the confirmation is a comparison and an absolute
 * threshold would read somebody else's lock as ours.
 */
export async function instruct(args: {
  security: string;
  action: PledgeAction;
  quantity: number;
  actor?: string;
}): Promise<PledgeRow> {
  if (!dbConfigured) throw new Error("No database is configured.");
  /*
   * Checked before anything is written, not after.
   *
   * The row exists to say an instruction may be in flight, which is the only
   * way to find out what happened to one after a timeout. A missing BPID is
   * knowable without sending anything, so recording an attempt for it would
   * put a failure that never left the building into the one state reserved
   * for a message that might be out there.
   */
  const able = await canInstruct();
  if (!able.ok) throw new Error(`Cannot instruct the CSD: ${able.reason}.`);

  const S = args.security.toUpperCase();
  await migrate();
  const sql = db();

  const [sec] = await sql<{ isin: string | null; name: string }[]>`
    select isin, name from capx.securities where symbol = ${S}`;
  if (!sec?.isin) {
    throw new Error(
      `No ISIN is recorded for ${S}. The CSD identifies a security by ISIN and will not take a ticker.`,
    );
  }

  const {
    cdsAccount, holdingOf, pledge, releasePledge,
  } = await import("./dseCustody");
  const account = cdsAccount(INVESTOR_ACCOUNT);

  /* Everything the CSD says about this security before we ask for anything.
     All three, because which of them a pledge moves is exactly what is in
     question — see the note on was_total in db.ts. */
  const before = await holdingOf(account, S).catch(() => null);
  const wasPledged = before?.pledgedBalance ?? 0;
  const wasTotal = before?.totalBalance ?? null;
  const wasFree = before?.freeBalance ?? null;

  /* The row goes in before the instruction leaves, so a timeout leaves
     evidence rather than silence. */
  const [row] = await sql<{ id: string }[]>`
    insert into capx.pledge_instructions
      (security, action, quantity, isin, investor_account, broker_code,
       was_pledged, was_total, was_free, status, actor)
    values (${S}, ${args.action}, ${args.quantity}, ${sec.isin},
            ${INVESTOR_ACCOUNT}, ${CUSTODY_ACCOUNT},
            ${wasPledged}, ${wasTotal}, ${wasFree}, 'sending',
            ${args.actor ?? null})
    returning id::text`;
  const id = row.id;

  const req = {
    securityIsin: sec.isin,
    securityDesc: sec.name,
    quantity: args.quantity,
    investorAccount: INVESTOR_ACCOUNT,
    custodyAccount: CUSTODY_ACCOUNT,
  };

  let accepted;
  try {
    accepted = args.action === "hold" ? await pledge(req) : await releasePledge(req);
  } catch (e) {
    const why = e instanceof Error ? e.message : "the instruction failed";
    await sql`
      update capx.pledge_instructions set status = 'failed', reason = ${why}
       where id = ${id}::uuid`;
    /*
     * A failure here may still have been taken. Their guide forbids an
     * automatic retry, so the row is marked and a person decides; the
     * holdings are the only thing that can settle it.
     */
    return readOne(id);
  }

  await sql`
    update capx.pledge_instructions
       set status = 'accepted', request_id = ${accepted.requestId},
           upstream_accepted = ${accepted.upstreamAccepted},
           upstream_code = ${accepted.upstreamCode},
           upstream_message = ${accepted.upstreamMessage},
           csd_transaction_id = ${accepted.csd.transactionId},
           csd_processing_id = ${accepted.csd.processingId},
           csd_status = ${accepted.csd.status},
           trade_date = ${accepted.tradeDate}, settlement_date = ${accepted.settlementDate}
     where id = ${id}::uuid`;

  await confirm(id);
  return readOne(id);
}

/**
 * Re-reads the holdings and settles what an accepted instruction amounted to.
 *
 * Separate from `instruct` and safe to call again, because the CSD may still
 * be processing when the instruction returns. Nothing here ever resends.
 */
export async function confirm(id: string): Promise<PledgeRow> {
  await migrate();
  const sql = db();

  const [row] = await sql<{
    security: string; action: PledgeAction; quantity: string;
    was_pledged: string | null; was_total: string | null; was_free: string | null;
    upstream_accepted: boolean | null;
    upstream_message: string | null; csd_status: string | null;
    investor_account: string;
  }[]>`
    select security, action, quantity::float8::text, was_pledged::float8::text,
           was_total::float8::text, was_free::float8::text,
           upstream_accepted, upstream_message, csd_status, investor_account
      from capx.pledge_instructions where id = ${id}::uuid`;
  if (!row) throw new Error("No such instruction.");

  const { cdsAccount, holdingOf } = await import("./dseCustody");
  const now = await holdingOf(cdsAccount(row.investor_account), row.security).catch(() => null);
  if (!now) return readOne(id);

  const was = Number(row.was_pledged ?? 0);
  const quantity = Number(row.quantity);
  /* A hold should raise the pledged balance; a release should lower it. The
     direction is read from the action rather than from the sign of the
     difference, so a move the wrong way cannot be counted as progress. */
  const movedBy = row.action === "hold"
    ? now.pledgedBalance - was
    : was - now.pledgedBalance;

  /*
   * What else moved, for the case where the pledged balance did not.
   *
   * Null when the before-figure predates these columns, which is not the
   * same as zero and must not read as "nothing changed".
   */
  const fellBy = (before: string | null, after: number): number | null =>
    before === null ? null : Number(before) - after;

  const { status, reason } = outcomeOf({
    upstreamAccepted: row.upstream_accepted, movedBy, quantity,
    action: row.action,
    upstreamMessage: row.upstream_message, csdStatus: row.csd_status,
    totalFellBy: fellBy(row.was_total, now.totalBalance),
    freeFellBy: fellBy(row.was_free, now.freeBalance),
  });

  await sql`
    update capx.pledge_instructions
       set status = ${status}, reason = ${reason},
           confirmed_at = ${status === "confirmed" ? sql`now()` : null}
     where id = ${id}::uuid`;

  return readOne(id);
}

async function readOne(id: string): Promise<PledgeRow> {
  const [r] = await db()<{
    id: string; security: string; action: PledgeAction; quantity: string;
    status: PledgeStatus; request_id: string | null; upstream_accepted: boolean | null;
    was_pledged: string | null; reason: string | null;
    created_at: string; confirmed_at: string | null;
  }[]>`
    select id::text, security, action, quantity::float8::text, status, request_id,
           upstream_accepted, was_pledged::float8::text, reason,
           created_at::text, confirmed_at::text
      from capx.pledge_instructions where id = ${id}::uuid`;
  return {
    id: r.id, security: r.security, action: r.action,
    quantity: Number(r.quantity), status: r.status,
    requestId: r.request_id, upstreamAccepted: r.upstream_accepted,
    wasPledged: r.was_pledged === null ? null : Number(r.was_pledged),
    reason: r.reason, createdAt: r.created_at, confirmedAt: r.confirmed_at,
  };
}

/** The instructions, newest first, for the desk. */
export async function recentPledges(limit = 50): Promise<PledgeRow[]> {
  if (!dbConfigured) return [];
  await migrate();
  const rows = await db()<{ id: string }[]>`
    select id::text from capx.pledge_instructions
     order by created_at desc limit ${limit}`;
  return Promise.all(rows.map((r) => readOne(r.id)));
}

/**
 * What the CSD says is locked for one security, right now.
 *
 * The figure `custody.ts` folds in beside the filed attestation and the
 * on-chain registry. Null when it cannot be read, which must never be taken
 * as zero: an unreachable exchange is not evidence that a lock was released,
 * and treating it as such would strand every token behind an outage.
 */
export async function csdLocked(security: string): Promise<number | null> {
  if (!pledgingConfigured) return null;
  try {
    const { cdsAccount, holdingOf } = await import("./dseCustody");
    const h = await holdingOf(cdsAccount(INVESTOR_ACCOUNT), security.toUpperCase());
    return h ? h.pledgedBalance : 0;
  } catch {
    return null;
  }
}

/**
 * The CSD's holdings against CAPX's own books, security by security.
 *
 * The question the custody attestation could never answer honestly: are the
 * tokens outstanding actually covered by shares the exchange has locked? A
 * filing answers it with a document, and a document agrees with whatever it
 * says. This compares what is issued against `pledgedBalance`, which the
 * exchange maintains and neither CAPX nor the broker can write.
 *
 * `free` is reported beside it because the two failures look different and
 * need different responses. Issued beyond pledged is over-issuance and is
 * urgent. Shares sitting unpledged in the account are not a breach at all —
 * they are headroom nobody has locked yet, which is only a problem if
 * somebody believed they were backing something.
 */
export type CsdRow = {
  symbol: string;
  /** Null throughout when the exchange could not be read. */
  total: number | null;
  free: number | null;
  pledged: number | null;
  reserved: number | null;
  pendingSale: number | null;
  pendingBuy: number | null;
  /** Tokens outstanding, and what customers are owed of them. */
  issued: number;
  clientHeld: number;
  /** Issued beyond what the CSD has locked. The number that matters. */
  overIssued: number;
  /** Locked beyond what is issued: headroom, not a breach. */
  headroom: number;
  /**
   * True when the CSD holds this security but our own register does not
   * list it. Nothing is issued against it and nothing is wrong with it —
   * but a custody view that quietly omits a position the exchange is
   * holding in our name is the wrong way round, so it is shown and
   * labelled rather than dropped.
   */
  unregistered?: boolean;
  note: string | null;
};

export async function csdReconciliation(): Promise<{
  readable: boolean;
  account: string | null;
  /** Whether an instruction could be sent, and why not when it could not. */
  canInstruct: boolean;
  blockedBecause: string | null;
  /** Why the exchange could not be read. CAPX's desk only. */
  unreadableBecause: string | null;
  rows: CsdRow[];
} | null> {
  if (!dbConfigured) return null;
  await migrate();

  const { dseSecurities } = await import("./dseSecurities");
  const { backing } = await import("./custody");
  const able = await canInstruct().catch(() => ({ ok: false, reason: "unknown" }));
  const list = (await dseSecurities().catch(() => [])).filter((d) => d.kind === "dse");
  if (!list.length) {
    return { readable: false, account: null, canInstruct: able.ok,
             blockedBecause: able.reason, unreadableBecause: null, rows: [] };
  }

  /* One request for the whole account rather than one per security: the
     holdings enquiry answers for every security it holds. */
  let holdings: Awaited<ReturnType<
    typeof import("./dseCustody")["holdingsByCds"]>> | null = null;
  let whyUnreadable: string | null = null;
  if (pledgingConfigured) {
    try {
      const { cdsAccount, holdingsByCds } = await import("./dseCustody");
      holdings = await holdingsByCds(cdsAccount(INVESTOR_ACCOUNT));
    } catch (e) {
      /*
       * Unreadable, reported as such rather than as zeros — a
       * reconciliation showing nothing pledged would read as a total breach
       * when it is a network problem. But the cause is kept, because "could
       * not be read" with no reason leaves a desk nothing to do.
       */
      const { describeCsdFailure } = await import("./dseCustody");
      whyUnreadable = describeCsdFailure(e);
      console.error("CSD holdings read failed:", e);
      holdings = null;
    }
  } else {
    whyUnreadable = "no investor account or safe-custody account is configured";
  }

  const by = new Map((holdings ?? []).map((h) => [h.symbol, h]));

  const rows: CsdRow[] = [];
  for (const sec of list) {
    const b = await backing(sec.symbol).catch(() => null);
    const h = by.get(sec.symbol) ?? null;
    const issued = b?.issued ?? 0;
    const pledged = holdings === null ? null : h?.pledgedBalance ?? 0;

    rows.push({
      symbol: sec.symbol,
      total: holdings === null ? null : h?.totalBalance ?? 0,
      free: holdings === null ? null : h?.freeBalance ?? 0,
      pledged,
      reserved: holdings === null ? null : h?.reservedBalance ?? 0,
      pendingSale: holdings === null ? null : h?.pendingSale ?? 0,
      pendingBuy: holdings === null ? null : h?.pendingBuy ?? 0,
      issued,
      clientHeld: b?.clientHeld ?? 0,
      overIssued: pledged === null ? 0 : Math.max(0, issued - pledged),
      headroom: pledged === null ? 0 : Math.max(0, pledged - issued),
      note: holdings === null
        ? "the exchange could not be read"
        : h ? null : "the account holds none of this security",
    });
  }

  /*
   * Anything the CSD holds that our register does not name.
   *
   * The loop above walks our securities and asks the exchange about each,
   * so a holding we have never registered cannot appear in it. That is the
   * wrong default for an oversight page: DSE pledged 22 AFRIPRISE shares
   * under this account on 11 Dec 2026 and the panel would have shown
   * nothing at all, which reads as "the exchange is holding nothing for
   * CAPX" rather than "CAPX does not list this security".
   *
   * Issued is 0 by construction — we cannot have minted against a security
   * we do not have — so these can never be over-issued. They are reported
   * so that a position in our name is never silently absent.
   */
  const known = new Set(list.map((sec) => sec.symbol));
  for (const h of holdings ?? []) {
    if (known.has(h.symbol)) continue;
    rows.push({
      symbol: h.symbol,
      total: h.totalBalance,
      free: h.freeBalance,
      pledged: h.pledgedBalance,
      reserved: h.reservedBalance,
      pendingSale: h.pendingSale,
      pendingBuy: h.pendingBuy,
      issued: 0,
      clientHeld: 0,
      overIssued: 0,
      headroom: h.pledgedBalance,
      unregistered: true,
      note: "held at the exchange, not listed in the CAPX register",
    });
  }

  return {
    readable: holdings !== null,
    account: pledgingConfigured ? INVESTOR_ACCOUNT : null,
    canInstruct: able.ok,
    blockedBecause: able.reason,
    unreadableBecause: whyUnreadable,
    rows,
  };
}
