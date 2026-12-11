"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  tzs, qty, when, day, Pill, kycTone, statusTone, Tx, Addr, Ref,
  Table, Td, Row, Toolbar, Stat, Cell, Fact, downloadCsv, useSearch, useSort, sorted,
  type Choice,
} from "./dse/shared";
import { DeskNav, type DeskSection } from "./DeskNav";

/**
 * The exchange's portal onto CAPX's Dar es Salaam book.
 *
 * Laid out as a filing cabinet rather than a dashboard, because the reader's
 * job is to check rather than to trade: the register, the blotter, the
 * custody file, the money, and the log of who opened what. Every number is
 * live from the same tables CAPX and the customer read.
 *
 * Every table searches, filters, sorts and downloads. That is not polish —
 * a supervisor arrives with a question about one person or one security, and
 * a page that can only be scrolled makes them read two hundred rows to answer
 * it. And every hash is a link, because a hash that cannot be followed is a
 * claim the reader has been asked to take on trust, on the one page whose
 * entire purpose is not having to.
 *
 * Two deliberate absences. There is nothing to click that changes anything,
 * because the token behind it cannot change anything and a disabled control
 * is a worse way of saying so. And there is no US security anywhere — not
 * greyed out, not filtered in the browser, simply never sent.
 *
 * The token lives in React state and is never written to storage. A
 * supervisory credential left in localStorage outlives the person's attention
 * and the browser session, and this one opens identity documents.
 */

type Position = { symbol: string; qty: number };

type Security = {
  symbol: string; name: string; status: string;
  token: string | null; decimals: number; chainId: number;
  holders: number; held: number;
  custodian: string | null; locked: number | null;
  attestationExpires: string | null; fresh: boolean;
  issued: number | null; clientHeld: number | null; unallocated: number | null;
  ratioPct: number | null; headroom: number | null; drift: number | null;
  backingError: string | null;
};

/** What the exchange's own CSD reports, per security. */
type CsdRow = {
  symbol: string; pledged: number | null; free: number | null;
  total: number | null; issued: number; overIssued: number;
  /** Held at the exchange under our account but absent from our register. */
  unregistered?: boolean;
};
type Csd = {
  account: string | null; readable: boolean; unreadableBecause: string | null;
  rows: CsdRow[];
} | null;

type Overview = {
  securities: Security[];
  holders: number; verified: number; pending: number; unverified: number;
  orders30d: number; turnover30d: number;
  cashHeldTzs: number; depositedTzs: number; withdrawnTzs: number;
};

type RegisterRow = {
  userId: string; name: string | null; email: string; phone: string | null; country: string;
  kycStatus: string; kycSource: string | null; kycAttestedBy: string | null; joined: string;
  positions: Position[]; trades: number; lastTrade: string | null; cashTzs: number;
};

type Order = {
  id: string; userId: string; name: string | null; email: string; kycStatus: string;
  reference: string;
  side: string; symbol: string; qty: number | null; price: number | null;
  amountTzs: number | null; status: string; error: string | null;
  createdAt: string; settledAt: string | null; txHash: string | null;
};

type Custody = {
  attestations: { id: string; security: string; custodian: string; quantity: number;
                  locked: number; docRef: string | null; issuedAt: string; expiresAt: string;
                  status: string; approvedBy: string | null; approvedAt: string | null;
                  signer: string | null; fresh: boolean }[];
  issuance: { id: string; security: string; kind: string; quantity: number;
              txHash: string | null; actor: string | null; createdAt: string }[];
};

type Money = {
  deposits: { id: string; userId: string; name: string | null; email: string; amountTzs: number;
              status: string; route: string | null; reference: string | null;
              fundingTx: string | null; transferTx: string | null;
              createdAt: string; settledAt: string | null }[];
  withdrawals: { id: string; userId: string; name: string | null; email: string;
                 amountTzs: number; status: string; destination: string;
                 createdAt: string; sentAt: string | null }[];
  fees: { security: string; trades: number; considerationTzs: number; feeTzs: number;
          brokerTzs: number; capxTzs: number }[];
  split: { totalBps: number; brokerBps: number; capxBps: number };
};

type Anchor = {
  day: string; root: string; trades: number; txHash: string | null;
  status: string; error: string | null; postedAt: string | null; createdAt: string;
  liveRoot: string; liveTrades: number; matches: boolean;
};

type Access = { id: string; actor: string; action: string; subject: string | null;
                detail: Record<string, unknown>; ip: string | null; createdAt: string };

type Book = {
  actor: string; readOnly: boolean; overview: Overview; register: RegisterRow[];
  orders: Order[]; custody: Custody; money: Money; anchors: Anchor[]; access: Access[];
  csd?: Csd;
};

type File = {
  user: { userId: string; name: string | null; email: string; phone: string | null;
          country: string; nida: string | null; docType: string | null; kycStatus: string;
          kycSource: string | null; kycAttestedBy: string | null; kycAttestedAt: string | null;
          joined: string };
  documents: { id: string; docType: string; docNumber: string | null; status: string;
               reason: string | null; reviewedBy: string | null; reviewedAt: string | null;
               filedAt: string; docMime: string; selfieMime: string;
               docGrant: string | null; selfieGrant: string | null }[];
  positions: { symbol: string; qty: number; bought: number; sold: number }[];
  orders: { id: string; reference: string; side: string; symbol: string;
            qty: number | null; price: number | null;
            amountTzs: number | null; status: string; createdAt: string;
            settledAt: string | null; txHash: string | null }[];
  ledger: { id: string; kind: string; asset: string; amount: number; ref: string | null;
            createdAt: string }[];
  deposits: { id: string; amountTzs: number; status: string; route: string | null;
              reference: string | null; fundingTx: string | null; transferTx: string | null;
              createdAt: string; settledAt: string | null }[];
  withdrawals: { id: string; amountTzs: number; status: string; destination: string;
                 createdAt: string; sentAt: string | null }[];
};


const ALL: Choice = { label: "All", value: "" };
const choices = (label: string, values: string[]): Choice[] =>
  [{ label, value: "" }, ...[...new Set(values)].sort().map((v) => ({ label: v, value: v }))];

export function DseOversight() {
  const [token, setToken] = useState("");
  const [book, setBook] = useState<Book | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);

  const load = useCallback(async (t: string) => {
    if (!t) return;
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/dse/oversight",
        { headers: { authorization: `Bearer ${t}` }, cache: "no-store" });
      const j = await r.json();
      if (!j.ok) {
        throw new Error(j.code === "unauthorised" ? "That token was not accepted." : j.error);
      }
      setBook(j as Book);
      setLoadedAt(new Date());
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load the book.");
    } finally {
      setBusy(false);
    }
  }, []);

  /* Refreshed on a timer once in, because somebody supervising a live market
     should not have to wonder whether what is on screen is from this hour. */
  useEffect(() => {
    if (!book || !token) return;
    const id = setInterval(() => void load(token), 60_000);
    return () => clearInterval(id);
  }, [book, token, load]);

  const openFile = async (userId: string) => {
    setFileBusy(true); setFile(null); setErr(null);
    try {
      const r = await fetch(
        `/api/dse/customer?id=${encodeURIComponent(userId)}`,
        { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error ?? "Could not open that file.");
      setFile(j as File);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not open that file.");
      setFileBusy(false);
      return;
    }
    setFileBusy(false);
  };

  if (!book) {
    return (
      <div className="mx-auto max-w-[520px] px-5 pb-24 pt-20 sm:px-8">
        <div className="eyebrow">Dar es Salaam Stock Exchange</div>
        <h1 className="display mt-3 text-3xl">Oversight portal.</h1>
        <p className="mt-3 text-[13.5px] leading-relaxed text-[var(--muted)]">
          The CAPX book in DSE-listed securities: the shareholder register, every order,
          what backs each token, the money in and out, and a record of who looked at what.
          Read-only.
        </p>
        <input
          value={token}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void load(token); }}
          type="password" placeholder="Access token"
          className="mt-6 w-full rounded-xl border hairline bg-transparent px-3.5 py-2.5 text-sm outline-none focus:border-[var(--color-accent)]"
        />
        <button
          onClick={() => void load(token)} disabled={busy || !token}
          className="mt-3 w-full rounded-full bg-[var(--fg)] py-3 text-sm font-medium text-[var(--bg)] disabled:opacity-50">
          {busy ? "Opening…" : "Open the book"}
        </button>
        {err && <p className="mt-3 text-xs text-[var(--color-down)]">{err}</p>}
        <p className="mt-6 text-[11px] leading-relaxed text-[var(--muted)]">
          Opening a shareholder&apos;s file or an identity document is recorded against this
          token, with the time it happened. The log is on the last tab and you can read your
          own.
        </p>
      </div>
    );
  }

  /*
   * The rooms of the book, in the order a supervisor works through them.
   *
   * Anchors on one scroll rather than tabs, matching the other desks. The
   * whole payload already arrives in one request, so tabs were hiding
   * content that was in the browser anyway — and a supervisor checking a
   * holding against its attestation had to remember one tab while reading
   * another. The counts are the hints: the useful thing to know before
   * jumping is how much is in there.
   */
  const n = (x: number) => x.toLocaleString();
  const SECTIONS: DeskSection[] = [
    { id: "securities", label: "Securities",
      hint: `${n(book.overview.securities.length)} listed · backing and cover` },
    { id: "register", label: "Register",
      hint: `${n(book.register.length)} shareholders and their holdings` },
    { id: "orders", label: "Orders",
      hint: `${n(book.orders.length)} trades, with the chain behind them` },
    { id: "custody", label: "Custody",
      hint: `${n(book.custody.attestations.length)} filings · ${n(book.custody.issuance.length)} mints` },
    { id: "money", label: "Money",
      hint: `${n(book.money.deposits.length + book.money.withdrawals.length)} deposits and withdrawals` },
    { id: "access", label: "Access log",
      hint: `${n(book.access.length)} files and documents opened` },
  ];

  return (
    <div className="mx-auto max-w-[1400px] px-5 pb-24 pt-10 sm:px-8 sm:pt-14">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <div className="eyebrow">Dar es Salaam Stock Exchange · oversight</div>
          <h1 className="display mt-2 text-3xl">The CAPX book.</h1>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-[var(--muted)]">
          <Pill tone="flat">{book.actor}</Pill>
          {book.readOnly && <Pill tone="flat">read-only</Pill>}
          <span className="tnum">
            {loadedAt ? `as at ${loadedAt.toLocaleTimeString("en-GB", { timeStyle: "short" })}` : ""}
          </span>
          <button onClick={() => void load(token)} className="underline underline-offset-2">
            {busy ? "refreshing…" : "refresh"}
          </button>
        </div>
      </div>

      <p className="mt-3 max-w-3xl text-[13px] leading-relaxed text-[var(--muted)]">
        Everything CAPX holds in Dar es Salaam listings: who owns what, every order behind it,
        what backs each token, and the money in and out.
      </p>

      {err && <p className="mt-4 text-xs text-[var(--color-down)]">{err}</p>}

      <div className="mt-6 lg:flex lg:items-start lg:gap-10">
        <DeskNav sections={SECTIONS} title="The CAPX book"
          subtitle="Holdings, orders, custody and money — read-only." />
        <div className="min-w-0 flex-1">
          <section id="securities" className="scroll-mt-24">
            <OverviewTab o={book.overview} c={book.custody} csd={book.csd ?? null} />
          </section>
          <section id="register" className="mt-14 scroll-mt-24">
            <h2 className="text-sm font-medium">Register</h2>
            <RegisterTab rows={book.register} onOpen={openFile} />
          </section>
          <section id="orders" className="mt-14 scroll-mt-24">
            <h2 className="text-sm font-medium">Orders</h2>
            <OrdersTab rows={book.orders} anchors={book.anchors ?? []} token={token}
              onOpen={openFile} />
          </section>
          <section id="custody" className="mt-14 scroll-mt-24">
            <h2 className="text-sm font-medium">Custody</h2>
            <CustodyTab c={book.custody} securities={book.overview.securities} />
          </section>
          <section id="money" className="mt-14 scroll-mt-24">
            <h2 className="text-sm font-medium">Money</h2>
            <MoneyTab m={book.money} />
          </section>
          <section id="access" className="mt-14 scroll-mt-24">
            <h2 className="text-sm font-medium">Access log</h2>
            <AccessTab rows={book.access} />
          </section>
        </div>
      </div>

      {(file || fileBusy) && (
        <CustomerFile file={file} busy={fileBusy} token={token} onClose={() => setFile(null)} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

/**
 * The primary broker, named so a reader can see at a glance whether the
 * shares sit where CAPX says they sit.
 */
const PRIMARY_BROKER = "FIMCO";

/**
 * One security, laid out as the securities desk lays it out.
 *
 * This was a ten-column table. The columns were all correct and a supervisor
 * could not use them: the question an exchange actually arrives with is
 * "who says these shares exist, when did they say it, and does the chain
 * agree" — and that is one security read downwards, not ten securities read
 * across. The numbers are unchanged; what is added is the provenance behind
 * them, which was on the custody tab and therefore two clicks from the
 * figure it explains.
 */
function SecurityCard({ s, c, csd }: { s: Security; c: Custody; csd: CsdRow | null }) {
  /* The attestation these figures rest on: the newest in force, or the
     newest of any kind when none is, because "the last one expired in
     August" is the useful sentence and an empty space is not. */
  const filings = (c?.attestations ?? [])
    .filter((a) => a.security === s.symbol)
    .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  const filing = filings.find((a) => a.fresh) ?? filings[0] ?? null;

  /* Both guarded: this is the one page where a missing field should cost a
     dash rather than a white screen in front of the exchange. */
  const mints = (c?.issuance ?? [])
    .filter((i) => i.security === s.symbol)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const under = s.ratioPct !== null && s.ratioPct < 100;
  const isPrimary = (s.custodian ?? "").trim().toUpperCase().startsWith(PRIMARY_BROKER);

  return (
    <div className={`rounded-3xl border p-5 ${
      under || !s.fresh ? "border-[var(--color-down)]/50 bg-[var(--color-down)]/[0.05]" : "hairline"}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <span className="text-xl font-medium">{s.symbol}</span>
          <span className="ml-2 text-sm text-[var(--muted)]">{s.name}</span>
          <span className="ml-2 align-middle">
            <Pill tone={s.status === "live" ? "ok" : "warn"}>{s.status}</Pill>
          </span>
        </div>
        <div className={`text-2xl font-medium ${under ? "text-[var(--color-down)]" : "text-[var(--color-up)]"}`}>
          {s.ratioPct === null
            ? <span className="text-[var(--muted)]">—</span>
            : <span className="tnum">{s.ratioPct.toFixed(2)}%</span>}
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-[var(--border)] sm:grid-cols-3 lg:grid-cols-6">
        <Cell label="Issued" tone={s.issued === null ? "bad" : undefined}
          title={s.backingError ?? undefined}
          value={s.issued === null ? "unread" : qty(s.issued)} />
        <Cell label="Held by customers" value={qty(s.held)} />
        <Cell label="Unallocated" value={s.unallocated === null ? "—" : qty(s.unallocated)} />
        <Cell label="Locked" value={s.locked === null ? "—" : qty(s.locked)} />
        <Cell label="Headroom" value={s.headroom === null ? "—" : qty(s.headroom)} />
        <Cell label="Holders" value={String(s.holders)} />
      </div>

      <p className="mt-3 text-[11px] leading-relaxed text-[var(--muted)]">
        {s.attestationExpires
          ? s.fresh
            ? `Attestation in force until ${day(s.attestationExpires)}.`
            : `Attestation expired ${day(s.attestationExpires)}. It backs nothing, and issuance is blocked until one is approved.`
          : "No attestation has ever been filed for this security."}
      </p>

      {/*
        * The exchange's own figures, beside CAPX's.
        *
        * Everything above this line is CAPX saying what it holds, with a
        * broker's filing behind it. This row is the CSD's answer to the same
        * question, and it is the only number on the card the reader does not
        * have to take on trust. Where they disagree the gap is named rather
        * than left to subtraction.
        */}
      <div className="mt-3 rounded-2xl border hairline p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="eyebrow">At the exchange</span>
          {csd === null || !csd
            ? <span className="text-[11px] text-[var(--muted)]">not read</span>
            : <span className="tnum text-[11px]">
                pledged {csd.pledged === null ? "—" : qty(csd.pledged)}
                {" · free "}{csd.free === null ? "—" : qty(csd.free)}
                {csd.total !== null && <span className="text-[var(--muted)]">
                  {" · "}{qty(csd.total)} held in the account</span>}
              </span>}
        </div>
        {csd && csd.overIssued > 0 && (
          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--color-down)]">
            {qty(csd.overIssued)} issued that the CSD has not locked shares against. The filed
            attestation is backing those tokens and the exchange is not.
          </p>
        )}
        {!csd && (
          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--muted)]">
            The CSD did not answer for this security, so nothing here is a comparison.
          </p>
        )}
      </div>

      <div className="mt-3 grid gap-x-8 gap-y-0 sm:grid-cols-2">
        <Fact label="Attested by">
          {s.custodian
            ? <>{s.custodian}{isPrimary && <span className="text-[var(--muted)]"> · main broker</span>}</>
            : <span className="text-[var(--color-down)]">nobody — awaiting {PRIMARY_BROKER}</span>}
        </Fact>
        <Fact label="Token">
          <Addr address={s.token} kind="token" chainId={s.chainId} />
        </Fact>
        {filing && (
          <>
            <Fact label="Filed">
              {day(filing.issuedAt)} → {day(filing.expiresAt)}
              {!filing.fresh && <span className="text-[var(--color-down)]"> · expired</span>}
            </Fact>
            <Fact label="Shares attested">
              <span className="tnum">{qty(filing.quantity)}</span>
              <span className="text-[var(--muted)]"> · {qty(filing.locked)} locked</span>
            </Fact>
            <Fact label="Signed by">
              {filing.signer ?? <span className="text-[var(--muted)]">not recorded</span>}
            </Fact>
            <Fact label="Approved by">
              {filing.approvedBy
                ? <>{filing.approvedBy}{filing.approvedAt && <span className="text-[var(--muted)]"> · {day(filing.approvedAt)}</span>}</>
                : <Pill tone="warn">{filing.status}</Pill>}
            </Fact>
            <Fact label="Document">
              {filing.docRef
                ? <Ref value={filing.docRef} />
                : <span className="text-[var(--muted)]">none filed</span>}
            </Fact>
          </>
        )}
        <Fact label="Issuance events">
          {mints.length === 0
            ? <span className="text-[var(--muted)]">none recorded</span>
            : <>{mints.length}{" · last "}{day(mints[0].createdAt)}{" "}
                {mints[0].txHash
                  ? <Tx hash={mints[0].txHash} chainId={s.chainId} label="tx" />
                  : <span className="text-[var(--muted)]">off-chain</span>}
              </>}
        </Fact>
        {filings.length > 1 && (
          <Fact label="Earlier filings">
            {filings.length - 1} superseded
          </Fact>
        )}
      </div>

      {(s.drift ?? 0) !== 0 && (
        <p className="mt-3 rounded-xl border border-[var(--color-down)]/40 bg-[var(--color-down)]/[0.06] px-3 py-2 text-[11px] leading-relaxed text-[var(--color-down)]">
          Issuance drift of {qty(s.drift as number)}: the chain and the issuance log do not
          agree. One of them records a mint the other never saw, and until they are reconciled
          the larger figure is the one cover is measured against.
        </p>
      )}
    </div>
  );
}

function OverviewTab({ o, c, csd }: { o: Overview; c: Custody; csd: Csd }) {
  /* CSD rows with no matching security in the register. Kept out of the
     cards above, which are keyed by our own listing. */
  const unlisted = (csd?.rows ?? []).filter((r) => r.unregistered);
  const anyStale = o.securities.some((s) => !s.fresh);
  const anyDrift = o.securities.some((s) => (s.drift ?? 0) !== 0);

  return (
    <section className="mt-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Shareholders" value={o.holders.toLocaleString()}
          sub={`${o.verified} verified · ${o.pending} pending · ${o.unverified} not verified`} />
        <Stat label="Orders · 30 days" value={o.orders30d.toLocaleString()}
          sub={`${tzs(o.turnover30d)} TZS turnover`} />
        <Stat label="Shillings held" value={tzs(o.cashHeldTzs)}
          sub="Uninvested cash of holders on this book" />
        <Stat label="In / out" value={`${tzs(o.depositedTzs)} / ${tzs(o.withdrawnTzs)}`}
          sub="All time, shillings" />
      </div>

      <h2 className="mt-8 text-sm font-medium">Listed securities</h2>
      <p className="mt-1 max-w-3xl text-[12px] leading-relaxed text-[var(--muted)]">
        One card per security, with the evidence behind its figures rather than beside them.{" "}
        <strong className="font-medium">Issued</strong> is what exists on chain;{" "}
        <strong className="font-medium">held by customers</strong> is the part claimed by
        shareholders and <strong className="font-medium">unallocated</strong> is the rest, which
        CAPX has issued but not sold. <strong className="font-medium">Locked</strong> is what the
        custodian confirms is earmarked against them, and the percentage is locked divided by
        issued. Every attestation names who signed it, who approved it and when it lapses — an
        attestation nobody can trace is a claim, not evidence.
      </p>

      {/*
        * Said once, loudly, rather than as "—" on every card. Nothing
        * pledged and nothing readable look identical in a cell, and on this
        * page they are opposite conclusions.
        */}
      {(!csd || !csd.readable) && (
        <p className="mt-3 rounded-2xl border border-[var(--color-down)]/40 bg-[var(--color-down)]/[0.06] p-3.5 text-[11px] leading-relaxed text-[var(--color-down)]">
          The CSD could not be read, so no figure below is a comparison against it — these are
          CAPX&apos;s own numbers and the broker&apos;s filing alone.
          {csd?.unreadableBecause ? ` ${csd.unreadableBecause}` : ""}
        </p>
      )}
      {csd?.readable && csd.account && (
        <p className="mt-3 text-[11px] text-[var(--muted)]">
          Exchange figures read live from CSD account <span className="tnum">{csd.account}</span>.
        </p>
      )}

      {o.securities.length === 0 ? (
        <p className="mt-4 rounded-2xl border hairline p-5 text-[12px] text-[var(--muted)]">
          No DSE securities are listed yet.
        </p>
      ) : (
        <div className="mt-4 grid gap-4">
          {o.securities.map((s) => (
            <SecurityCard key={s.symbol} s={s} c={c}
              csd={csd?.rows.find((r) => r.symbol === s.symbol) ?? null} />
          ))}
        </div>
      )}

      {unlisted.length > 0 && (
        <div className="mt-4 rounded-2xl border hairline p-5">
          <h3 className="text-[13px] font-medium">Held at the exchange, not listed here</h3>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--muted)]">
            The CSD reports these under account{" "}
            <span className="tnum">{csd?.account}</span> but the CAPX register does not
            name them. Nothing is issued against them, so none of it is customer-backed —
            they are shown because a position the exchange holds in CAPX&rsquo;s name
            should not be invisible on this page just because CAPX has not listed it.
          </p>
          <div className="mt-3 grid gap-2">
            {unlisted.map((r) => (
              <div key={r.symbol}
                className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[12px]">
                <span className="font-medium">{r.symbol}</span>
                <span className="text-[var(--muted)]">
                  pledged <span className="tnum" style={{ color: "var(--fg)" }}>
                    {r.pledged ?? "\u2014"}</span>
                </span>
                <span className="text-[var(--muted)]">
                  free <span className="tnum" style={{ color: "var(--fg)" }}>
                    {r.free ?? "\u2014"}</span>
                </span>
                <span className="text-[var(--muted)]">
                  unpledged total <span className="tnum" style={{ color: "var(--fg)" }}>
                    {r.total ?? "\u2014"}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {(anyStale || anyDrift) && (
        <div className="mt-3 rounded-2xl border p-3.5 text-[12px] leading-relaxed"
          style={{ borderColor: "var(--color-down)", color: "var(--color-down)" }}>
          {anyStale && <div>An attestation has expired. Evidence goes stale: a statement from
            months ago does not say the shares are there today, and an expired one backs nothing.</div>}
          {anyDrift && <div className={anyStale ? "mt-1" : ""}>Issuance drift: what the chain
            reports does not match what the issuance log recorded. The two should agree exactly.</div>}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ */

function RegisterTab({ rows, onOpen }: { rows: RegisterRow[]; onOpen: (id: string) => void }) {
  const [q, setQ] = useState("");
  const [kyc, setKyc] = useState("");
  const [sec, setSec] = useState("");
  const { sort, toggle } = useSort({ key: "joined", dir: "desc" });

  const searched = useSearch(rows, q, (r) => [r.name, r.email, r.phone, r.country, r.userId]);
  const filtered = useMemo(() => searched.filter((r) =>
    (!kyc || r.kycStatus === kyc) &&
    (!sec || r.positions.some((p) => p.symbol === sec))), [searched, kyc, sec]);

  const view = sorted(filtered, sort, (r, k) => ({
    name: r.name ?? r.email, kyc: r.kycStatus, trades: r.trades,
    cash: r.cashTzs, joined: r.joined, last: r.lastTrade,
    holdings: r.positions.reduce((n, p) => n + p.qty, 0),
  }[k]));

  const secs = [...new Set(rows.flatMap((r) => r.positions.map((p) => p.symbol)))];

  return (
    <section className="mt-6">
      <h2 className="text-sm font-medium">Shareholder register</h2>
      <p className="mt-1 text-[12px] text-[var(--muted)]">
        Everyone holding or having traded a DSE security. Opening a file is recorded against
        this token.
      </p>
      <Toolbar
        q={q} onQ={setQ} placeholder="Search name, email, phone, country or id…"
        shown={view.length} total={rows.length}
        filters={[
          { label: "Verification", value: kyc, onChange: setKyc,
            options: [{ ...ALL, label: "Any verification" },
                      ...["approved", "pending", "none", "rejected"].map((v) => ({ label: v, value: v }))] },
          { label: "Holds", value: sec, onChange: setSec,
            options: [{ ...ALL, label: "Any security" },
                      ...secs.sort().map((v) => ({ label: `holds ${v}`, value: v }))] },
        ]}
        onCsv={() => downloadCsv("dse-register",
          ["name", "email", "phone", "country", "kyc_status", "attested_by", "holdings",
           "trades", "last_trade", "cash_tzs", "joined", "user_id"],
          view.map((r) => [r.name, r.email, r.phone, r.country, r.kycStatus,
            r.kycAttestedBy ?? r.kycSource, r.positions.map((p) => `${p.symbol} ${p.qty}`).join(" / "),
            r.trades, r.lastTrade, r.cashTzs, r.joined, r.userId]))}
      />
      <Table sort={sort} onSort={toggle} empty="Nobody matches that."
        cols={[
          { key: "name", label: "Shareholder" }, { label: "Contact" },
          { key: "kyc", label: "Verification" }, { key: "holdings", label: "Holdings" },
          { key: "trades", label: "Trades", align: "right" },
          { key: "cash", label: "Cash (TZS)", align: "right" },
          { key: "joined", label: "Joined" }, { label: "" },
        ]}>
        {view.map((r) => (
          <Row key={r.userId}>
            <Td>
              <div className="font-medium">{r.name ?? "—"}</div>
              <div className="text-[11px] text-[var(--muted)]">{r.country}</div>
            </Td>
            <Td>
              <div className="break-all">{r.email}</div>
              <div className="text-[11px] text-[var(--muted)]">{r.phone ?? "—"}</div>
            </Td>
            <Td>
              <Pill tone={kycTone(r.kycStatus)}>{r.kycStatus}</Pill>
              <div className="mt-1 text-[11px] text-[var(--muted)]">
                {r.kycAttestedBy ? `attested by ${r.kycAttestedBy}` : `by ${r.kycSource ?? "CAPX"}`}
              </div>
            </Td>
            <Td className="tnum">
              {r.positions.length
                ? r.positions.map((p) => (
                    <div key={p.symbol}>
                      <span className="font-medium">{p.symbol}</span> {qty(p.qty)}
                    </div>
                  ))
                : <span className="text-[var(--muted)]">—</span>}
            </Td>
            <Td align="right" className="tnum">
              {r.trades}
              <div className="text-[11px] text-[var(--muted)]">{day(r.lastTrade)}</div>
            </Td>
            <Td align="right" className="tnum">{tzs(r.cashTzs)}</Td>
            <Td>{day(r.joined)}</Td>
            <Td>
              <button onClick={() => onOpen(r.userId)}
                className="whitespace-nowrap rounded-full border hairline px-3 py-1 text-[11px] font-medium hover:surface">
                Open file
              </button>
            </Td>
          </Row>
        ))}
      </Table>
    </section>
  );
}

/* ------------------------------------------------------------------ */

/**
 * The daily anchors, each checked against the book as it stands now.
 *
 * The verdict column is the whole of it. A root on a chain proves nothing on
 * its own — the useful question is whether the trades on this screen still
 * produce the number that went out that night, and that is a comparison
 * rather than a claim. So the panel re-derives and says yes or no, and the
 * manifest hands over everything needed to run the same comparison without
 * CAPX in the middle.
 */
function AnchorPanel({ anchors, token }: { anchors: Anchor[]; token: string }) {
  const [how, setHow] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const posted = anchors.filter((a) => a.status === "posted");
  const broken = posted.filter((a) => !a.matches);

  /*
   * The manifest is fetched rather than held in the page, because it carries
   * a canonical line per trade and a year of those is not something to keep
   * in memory on the chance somebody asks for one day of it.
   */
  const download = async (day: string) => {
    setBusy(day); setErr(null);
    try {
      const r = await fetch(
        `/api/dse/anchor?day=${encodeURIComponent(day)}`,
        { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error ?? "Could not build that manifest.");
      downloadCsv(`dse-anchor-${day}`,
        ["reference", "leaf", "canonical", "order_id", "side", "security", "quantity",
         "price_tzs", "consideration_tzs", "status", "settled_at"],
        (j.trades as {
          reference: string; leaf: string; canonical: string; id: string; side: string;
          security: string; qty: string | null; price: string | null; cash: string | null;
          status: string; settledAt: string;
        }[]).map((t) => [t.reference, t.leaf, t.canonical, t.id, t.side, t.security,
          t.qty, t.price, t.cash, t.status, t.settledAt]));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not build that manifest.");
    } finally {
      setBusy(null);
    }
  };

  return (
    /* No heading or summary here any more: the section that folds this away
       carries both, and two "Daily anchors" headings one above the other
       read as a mistake rather than as structure. */
    <div>
      <button onClick={() => setHow(!how)}
        className="text-[11px] text-[var(--muted)] underline underline-offset-2">
        {how ? "hide the method" : "how to check this yourself"}
      </button>

      {broken.length > 0 && (
        <p className="mt-3 rounded-xl border px-3 py-2 text-[12px]"
          style={{ borderColor: "var(--color-down)", color: "var(--color-down)" }}>
          {broken.length === 1
            ? `The book no longer matches what was anchored for ${broken[0].day}.`
            : `The book no longer matches what was anchored on ${broken.length} days.`}
          {" "}Download that day&apos;s manifest and compare it against your own copy.
        </p>
      )}

      {how && (
        <div className="mt-3 max-w-[80ch] rounded-xl border hairline p-4 text-[12px] leading-relaxed">
          <p>
            Nothing below needs CAPX. It needs a SHA-256 implementation and the day&apos;s
            manifest, which is the button on each row.
          </p>
          <ol className="mt-3 list-decimal space-y-1.5 pl-4">
            <li>
              Each trade has a <em>canonical line</em>, in the manifest verbatim:
              {" "}<code className="tnum">order id|side|SECURITY|quantity|price|consideration|status|settled_at</code>.
              The figures are the database&apos;s own text, never a formatted version, so
              nothing shifts because a display changed.
            </li>
            <li>
              Its <em>leaf</em> is <code>SHA-256(canonical line)</code>, 32 bytes. The last
              part of a trade&apos;s reference is the first four bytes of its own leaf.
            </li>
            <li>
              Sort the day&apos;s leaves as hex strings, then hash them in pairs —
              {" "}<code>SHA-256(left ‖ right)</code> over the 32 raw bytes of each, not over
              their hex text. An odd one at any level is carried up unchanged, never paired
              with a copy of itself. Repeat until one value is left: that is the root.
            </li>
            <li>
              Open the day&apos;s transaction on Basescan and read its input data as UTF-8.
              It says <code className="tnum">CAPX.DSE.ANCHOR.v1 {"<day>"} trades={"<n>"} root={"<root>"}</code>,
              sent from the CAPX treasury to itself. There is no contract involved and
              nothing to decode.
            </li>
            <li>A day on which nothing settled is anchored with a root of 64 zeroes.</li>
          </ol>
          <p className="mt-3 text-[var(--muted)]">
            What this establishes is narrow and worth being exact about: that the record has
            not moved since the night it was written. It says nothing about whether a trade
            was priced fairly or whether the shares behind it existed — those are the custody
            tab&apos;s business. It is also only as good as your own copy of the root, so keep
            the manifests you download.
          </p>
        </div>
      )}

      {err && <p className="mt-3 text-[12px] text-[var(--color-down)]">{err}</p>}

      <div className="mt-3">
        <Table cols={[
          { label: "Day" }, { label: "Trades", align: "right" }, { label: "Root" },
          { label: "Anchored" }, { label: "Re-derived now" }, { label: "" },
        ]} empty="Nothing anchored yet.">
          {anchors.map((a) => (
            <Row key={a.day}>
              <Td className="whitespace-nowrap font-medium">{a.day}</Td>
              <Td align="right" className="tnum">{a.trades}</Td>
              <Td><Ref value={a.root} label={shortRoot(a.root)} /></Td>
              <Td>
                {a.status === "posted"
                  ? <Tx hash={a.txHash} />
                  : <>
                      <Pill tone={a.status === "failed" ? "bad" : "warn"}>{a.status}</Pill>
                      {/* break-words because what overflowed was a single
                          unbroken hex string, which a max-width alone cannot
                          wrap. The message itself is a sentence now, but old
                          rows and anything unrecognised still want it. */}
                      {a.error && (
                        <div className="mt-1 max-w-[32ch] break-words text-[11px] text-[var(--color-down)]">
                          {a.error}
                        </div>
                      )}
                    </>}
              </Td>
              <Td>
                {a.status !== "posted"
                  ? <span className="text-[var(--muted)]">—</span>
                  : a.matches
                    ? <Pill tone="ok">matches</Pill>
                    : <>
                        <Pill tone="bad">does not match</Pill>
                        <div className="mt-1 tnum text-[11px] text-[var(--muted)]">
                          {a.liveTrades} trade{a.liveTrades === 1 ? "" : "s"} now ·{" "}
                          {shortRoot(a.liveRoot)}
                        </div>
                      </>}
              </Td>
              <Td>
                <button onClick={() => void download(a.day)} disabled={busy === a.day}
                  className="whitespace-nowrap text-[11px] underline underline-offset-2 disabled:opacity-50">
                  {busy === a.day ? "building…" : "manifest"}
                </button>
              </Td>
            </Row>
          ))}
        </Table>
      </div>
    </div>
  );
}

/*
 * Enough of a root to recognise on screen; the click copies all 64.
 *
 * Tolerant of a missing one, which it was not. A row whose re-derived root
 * is absent — a day still being computed, a read that came back short —
 * threw here, and because this renders inside the anchors table it took the
 * whole oversight portal down with it. The exchange losing its entire window
 * into the book over one unset field is a bad trade for a dash.
 */
const shortRoot = (r: string | null | undefined) =>
  (r && r.length > 16 ? `${r.slice(0, 10)}…${r.slice(-6)}` : r || "—");

/* ------------------------------------------------------------------ */

function OrdersTab({ rows, anchors, token, onOpen }: {
  rows: Order[]; anchors: Anchor[]; token: string; onOpen: (id: string) => void;
}) {
  const [q, setQ] = useState("");
  const [sec, setSec] = useState("");
  const [side, setSide] = useState("");
  const [status, setStatus] = useState("");
  const { sort, toggle } = useSort({ key: "created", dir: "desc" });

  /* Counted here as well as inside the panel, so a mismatch is visible on
     the collapsed heading rather than only to somebody who opened it. */
  const broken = anchors.filter((a) => a.status === "posted" && !a.matches).length;

  const searched = useSearch(rows, q,
    (r) => [r.name, r.email, r.symbol, r.reference, r.id, r.txHash, r.error]);
  const filtered = useMemo(() => searched.filter((r) =>
    (!sec || r.symbol === sec) && (!side || r.side === side) && (!status || r.status === status)),
    [searched, sec, side, status]);

  const view = sorted(filtered, sort, (r, k) => ({
    created: r.createdAt, who: r.name ?? r.email, side: r.side, symbol: r.symbol,
    qty: r.qty, price: r.price, amount: r.amountTzs, status: r.status, settled: r.settledAt,
  }[k]));

  /*
   * The blotter leads; the anchors follow, folded away.
   *
   * This tab opened on the daily anchors — the hashing, the chain, the
   * re-derivation — and a supervisor arriving to look at trades had to read
   * past all of it to reach the trades. The anchors are the clever part and
   * the blotter is the part somebody actually came for, which is the wrong
   * way round for a page whose job is to answer questions about orders.
   *
   * Folded rather than removed: it still works and it is still the thing
   * that makes the blotter checkable, so it waits under a heading for
   * whoever wants it instead of explaining itself to everybody who does not.
   */
  const [showAnchors, setShowAnchors] = useState(false);

  return (
    <section className="mt-6">
      <h2 className="text-sm font-medium">Order blotter</h2>
      <p className="mt-1 max-w-[70ch] text-[12px] leading-relaxed text-[var(--muted)]">
        Every order in a DSE security, settled or not — shareholder, side, quantity, price,
        consideration and settlement time. Each carries a reference derived from its own terms,
        so a trade can be quoted elsewhere and a figure that changes afterwards no longer
        matches it. Click a reference to copy it.
      </p>
      <Toolbar
        q={q} onQ={setQ} placeholder="Search shareholder, security, reference or order id…"
        shown={view.length} total={rows.length}
        filters={[
          { label: "Security", value: sec, onChange: setSec,
            options: choices("Any security", rows.map((r) => r.symbol)) },
          { label: "Side", value: side, onChange: setSide,
            options: choices("Buy and sell", rows.map((r) => r.side)) },
          { label: "Status", value: status, onChange: setStatus,
            options: choices("Any status", rows.map((r) => r.status)) },
        ]}
        onCsv={() => downloadCsv("dse-orders",
          ["placed", "reference", "shareholder", "email", "side", "security", "quantity",
           "price_tzs", "consideration_tzs", "status", "settled", "tx_hash", "order_id"],
          view.map((r) => [r.createdAt, r.reference, r.name, r.email, r.side, r.symbol, r.qty,
            r.price, r.amountTzs, r.status, r.settledAt, r.txHash, r.id]))}
      />
      <Table sort={sort} onSort={toggle} empty="No orders match that."
        cols={[
          { key: "created", label: "Placed" }, { key: "who", label: "Shareholder" },
          { key: "side", label: "Side" }, { key: "symbol", label: "Security" },
          { key: "qty", label: "Quantity", align: "right" },
          { key: "price", label: "Price", align: "right" },
          { key: "amount", label: "Consideration", align: "right" },
          { key: "status", label: "Status" }, { label: "Reference" },
        ]}>
        {view.map((t) => (
          <Row key={t.id}>
            <Td className="whitespace-nowrap">{when(t.createdAt)}</Td>
            <Td>
              <button onClick={() => onOpen(t.userId)}
                className="text-left underline decoration-dotted underline-offset-2 hover:decoration-solid">
                {t.name ?? t.email}
              </button>
              <div className="mt-0.5"><Pill tone={kycTone(t.kycStatus)}>{t.kycStatus}</Pill></div>
            </Td>
            <Td className={t.side === "buy" ? "text-[var(--color-up)]" : "text-[var(--color-down)]"}>
              {t.side}
            </Td>
            <Td className="font-medium">{t.symbol}</Td>
            <Td align="right" className="tnum">{t.qty === null ? "—" : qty(t.qty)}</Td>
            <Td align="right" className="tnum">{t.price === null ? "—" : tzs(t.price)}</Td>
            <Td align="right" className="tnum">{t.amountTzs === null ? "—" : tzs(t.amountTzs)}</Td>
            <Td>
              <Pill tone={statusTone(t.status)}>{t.status}</Pill>
              {t.error && <div className="mt-1 text-[11px] text-[var(--color-down)]">{t.error}</div>}
              {t.settledAt && (
                <div className="mt-1 whitespace-nowrap text-[11px] text-[var(--muted)]">
                  {when(t.settledAt)}
                </div>
              )}
            </Td>
            <Td>
              <Ref value={t.reference} />
              {/* Shown underneath when there is one, rather than instead: a
                  DSE trade settles on CAPX's book, so the reference is the
                  record and a chain transaction, where one exists, is extra. */}
              {t.txHash && <div className="mt-1"><Tx hash={t.txHash} /></div>}
            </Td>
          </Row>
        ))}
      </Table>

      <div className="mt-10 border-t hairline pt-6">
        <button onClick={() => setShowAnchors(!showAnchors)}
          className="flex w-full items-baseline justify-between gap-3 text-left">
          <span className="text-sm font-medium">
            Daily anchors
            {/* A day that stopped matching cannot wait to be clicked on, so
                the count sits on the heading whether the panel is open or
                not — folding the proof away must not fold away its alarm. */}
            {broken > 0 && (
              <span className="ml-2 text-[11px] text-[var(--color-down)]">
                {broken === 1 ? "1 day no longer matches" : `${broken} days no longer match`}
              </span>
            )}
          </span>
          <span className="shrink-0 text-[11px] text-[var(--muted)] underline underline-offset-2">
            {showAnchors ? "hide" : "show"}
          </span>
        </button>
        <p className="mt-1 max-w-[70ch] text-[12px] leading-relaxed text-[var(--muted)]">
          Proof that the blotter above has not been edited since: each day&apos;s trades are
          hashed into one number and written to Base, and every row re-derives it from the
          trades as they stand now.
        </p>
        {showAnchors && (
          <div className="mt-6">
            <AnchorPanel anchors={anchors} token={token} />
          </div>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function CustodyTab({ c, securities }: { c: Custody; securities: Security[] }) {
  const [q, setQ] = useState("");
  const [sec, setSec] = useState("");
  const [force, setForce] = useState("");
  const att = useSort({ key: "issued", dir: "desc" });
  const iss = useSort({ key: "created", dir: "desc" });

  const chainOf = (symbol: string) =>
    securities.find((s) => s.symbol === symbol)?.chainId;

  const aSearched = useSearch(c.attestations, q, (r) => [r.security, r.custodian, r.docRef, r.signer, r.approvedBy]);
  const aFiltered = aSearched.filter((r) =>
    (!sec || r.security === sec) &&
    (!force || (force === "fresh" ? r.fresh : !r.fresh)));
  const aView = sorted(aFiltered, att.sort, (r, k) => ({
    security: r.security, custodian: r.custodian, quantity: r.quantity, locked: r.locked,
    issued: r.issuedAt, expires: r.expiresAt, status: r.status,
  }[k]));

  const iSearched = useSearch(c.issuance, q, (r) => [r.security, r.kind, r.actor, r.txHash]);
  const iFiltered = iSearched.filter((r) => !sec || r.security === sec);
  const iView = sorted(iFiltered, iss.sort, (r, k) => ({
    created: r.createdAt, security: r.security, kind: r.kind, quantity: r.quantity, by: r.actor,
  }[k]));

  return (
    <section className="mt-6 grid gap-10">
      <div>
        <h2 className="text-sm font-medium">Custody attestations</h2>
        <p className="mt-1 text-[12px] text-[var(--muted)]">
          What the custodian confirms holding, and how much of it is earmarked against tokens
          CAPX has issued. An expired attestation backs nothing and is shown rather than hidden.
        </p>
        <Toolbar
          q={q} onQ={setQ} placeholder="Search security, custodian, reference or signer…"
          shown={aView.length} total={c.attestations.length}
          filters={[
            { label: "Security", value: sec, onChange: setSec,
              options: choices("Any security", c.attestations.map((r) => r.security)) },
            { label: "In force", value: force, onChange: setForce,
              options: [{ label: "In force and expired", value: "" },
                        { label: "In force only", value: "fresh" },
                        { label: "Expired only", value: "stale" }] },
          ]}
          onCsv={() => downloadCsv("dse-attestations",
            ["security", "custodian", "held", "locked", "filed", "expires", "in_force",
             "status", "approved_by", "approved_at", "reference", "signer"],
            aView.map((a) => [a.security, a.custodian, a.quantity, a.locked, a.issuedAt,
              a.expiresAt, a.fresh ? "yes" : "no", a.status, a.approvedBy, a.approvedAt,
              a.docRef, a.signer]))}
        />
        <Table sort={att.sort} onSort={att.toggle} empty="No attestations match that."
          cols={[
            { key: "security", label: "Security" }, { key: "custodian", label: "Custodian" },
            { key: "quantity", label: "Held", align: "right" },
            { key: "locked", label: "Locked", align: "right" },
            { key: "issued", label: "Filed" }, { key: "expires", label: "Expires" },
            { key: "status", label: "Status" }, { label: "Approved by" }, { label: "Reference" },
          ]}>
          {aView.map((a) => (
            <Row key={a.id}>
              <Td className="font-medium">{a.security}</Td>
              <Td>{a.custodian}</Td>
              <Td align="right" className="tnum">{qty(a.quantity)}</Td>
              <Td align="right" className="tnum">{qty(a.locked)}</Td>
              <Td className="whitespace-nowrap">{day(a.issuedAt)}</Td>
              <Td><Pill tone={a.fresh ? "ok" : "bad"}>{day(a.expiresAt)}</Pill></Td>
              <Td><Pill tone={statusTone(a.status)}>{a.status}</Pill></Td>
              <Td>
                {a.approvedBy ?? "—"}
                <div className="text-[11px] text-[var(--muted)]">{day(a.approvedAt)}</div>
                {a.signer && <div className="text-[11px] text-[var(--muted)]">signed {a.signer}</div>}
              </Td>
              <Td className="text-[11px] break-all">{a.docRef ?? "—"}</Td>
            </Row>
          ))}
        </Table>
      </div>

      <div>
        <h2 className="text-sm font-medium">Issuance</h2>
        <p className="mt-1 text-[12px] text-[var(--muted)]">
          Every token minted and burned against those attestations. Each transaction links to
          the chain, where the quantity and the recipient can be checked independently of
          anything CAPX says here.
        </p>
        <Toolbar
          q={q} onQ={setQ} placeholder="Search security, action, actor or hash…"
          shown={iView.length} total={c.issuance.length}
          filters={[{ label: "Security", value: sec, onChange: setSec,
            options: choices("Any security", c.issuance.map((r) => r.security)) }]}
          onCsv={() => downloadCsv("dse-issuance",
            ["when", "security", "action", "quantity", "by", "tx_hash"],
            iView.map((i) => [i.createdAt, i.security, i.kind, i.quantity, i.actor, i.txHash]))}
        />
        <Table sort={iss.sort} onSort={iss.toggle} empty="No issuance matches that."
          cols={[
            { key: "created", label: "When" }, { key: "security", label: "Security" },
            { key: "kind", label: "Action" }, { key: "quantity", label: "Quantity", align: "right" },
            { key: "by", label: "By" }, { label: "Transaction" },
          ]}>
          {iView.map((i) => (
            <Row key={i.id}>
              <Td className="whitespace-nowrap">{when(i.createdAt)}</Td>
              <Td className="font-medium">{i.security}</Td>
              <Td>
                <Pill tone={i.kind === "mint" ? "ok" : "warn"}>{i.kind}</Pill>
              </Td>
              <Td align="right" className="tnum">{qty(i.quantity)}</Td>
              <Td>{i.actor ?? "—"}</Td>
              <Td><Tx hash={i.txHash} chainId={chainOf(i.security)} /></Td>
            </Row>
          ))}
        </Table>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function MoneyTab({ m }: { m: Money }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const dep = useSort({ key: "created", dir: "desc" });
  const wit = useSort({ key: "created", dir: "desc" });

  const dSearched = useSearch(m.deposits, q,
    (r) => [r.name, r.email, r.reference, r.route, r.fundingTx, r.transferTx, r.id]);
  const dView = sorted(dSearched.filter((r) => !status || r.status === status), dep.sort,
    (r, k) => ({ created: r.createdAt, who: r.name ?? r.email, amount: r.amountTzs,
                 route: r.route, status: r.status, settled: r.settledAt }[k]));

  const wSearched = useSearch(m.withdrawals, q, (r) => [r.name, r.email, r.destination, r.id]);
  const wView = sorted(wSearched.filter((r) => !status || r.status === status), wit.sort,
    (r, k) => ({ created: r.createdAt, who: r.name ?? r.email, amount: r.amountTzs,
                 status: r.status, sent: r.sentAt }[k]));

  const totalFee = m.fees.reduce((n, f) => n + f.feeTzs, 0);
  const totalCons = m.fees.reduce((n, f) => n + f.considerationTzs, 0);

  /* The destination is stored as JSON. Shown as something a person reads,
     with the raw value still on the row for anybody who wants it. */
  const destination = (raw: string) => {
    try {
      const d = JSON.parse(raw) as Record<string, unknown>;
      if (d.phone) return `mobile money · ${String(d.phone)}`;
      if (d.account_number) return `bank ${String(d.bank_code ?? "")} · ${String(d.account_number)}`;
      if (d.to_address) return `wallet · ${String(d.to_address)}`;
      return raw;
    } catch { return raw; }
  };

  return (
    <section className="mt-6 grid gap-10">
      <div>
        <h2 className="text-sm font-medium">Fees charged, by security</h2>
        <p className="mt-1 text-[12px] text-[var(--muted)]">
          {m.split.totalBps} bps of consideration, split {m.split.brokerBps} to the broker and{" "}
          {m.split.capxBps} to CAPX. The split is a rate, so the last two columns are that rate
          applied to what was charged rather than separately banked figures.
        </p>
        <Table cols={[
          { label: "Security" }, { label: "Settled trades", align: "right" },
          { label: "Consideration (TZS)", align: "right" }, { label: "Fees (TZS)", align: "right" },
          { label: "Broker", align: "right" }, { label: "CAPX", align: "right" },
        ]} empty="No fees charged yet.">
          {m.fees.map((f) => (
            <Row key={f.security}>
              <Td className="font-medium">{f.security}</Td>
              <Td align="right" className="tnum">{f.trades}</Td>
              <Td align="right" className="tnum">{tzs(f.considerationTzs)}</Td>
              <Td align="right" className="tnum">{tzs(f.feeTzs)}</Td>
              <Td align="right" className="tnum">{tzs(f.brokerTzs)}</Td>
              <Td align="right" className="tnum">{tzs(f.capxTzs)}</Td>
            </Row>
          ))}
          {m.fees.length > 1 && (
            <Row key="__total">
              <Td className="font-medium">All</Td>
              <Td align="right" className="tnum">{m.fees.reduce((n, f) => n + f.trades, 0)}</Td>
              <Td align="right" className="tnum">{tzs(totalCons)}</Td>
              <Td align="right" className="tnum">{tzs(totalFee)}</Td>
              <Td align="right" className="tnum">{tzs(m.fees.reduce((n, f) => n + f.brokerTzs, 0))}</Td>
              <Td align="right" className="tnum">{tzs(m.fees.reduce((n, f) => n + f.capxTzs, 0))}</Td>
            </Row>
          )}
        </Table>
      </div>

      <div>
        <h2 className="text-sm font-medium">Deposits</h2>
        <Toolbar
          q={q} onQ={setQ} placeholder="Search shareholder, reference, route or hash…"
          shown={dView.length} total={m.deposits.length}
          filters={[{ label: "Status", value: status, onChange: setStatus,
            options: choices("Any status",
              [...m.deposits.map((r) => r.status), ...m.withdrawals.map((r) => r.status)]) }]}
          onCsv={() => downloadCsv("dse-deposits",
            ["when", "shareholder", "email", "amount_tzs", "route", "status", "reference",
             "funding_tx", "transfer_tx", "settled", "deposit_id"],
            dView.map((d) => [d.createdAt, d.name, d.email, d.amountTzs, d.route, d.status,
              d.reference, d.fundingTx, d.transferTx, d.settledAt, d.id]))}
        />
        <Table sort={dep.sort} onSort={dep.toggle} empty="No deposits match that."
          cols={[
            { key: "created", label: "When" }, { key: "who", label: "Shareholder" },
            { key: "amount", label: "Amount (TZS)", align: "right" },
            { key: "route", label: "Route" }, { key: "status", label: "Status" },
            { label: "Reference" }, { label: "On chain" },
          ]}>
          {dView.map((d) => (
            <Row key={d.id}>
              <Td className="whitespace-nowrap">{when(d.createdAt)}</Td>
              <Td>{d.name ?? d.email}</Td>
              <Td align="right" className="tnum">{tzs(d.amountTzs)}</Td>
              <Td>{d.route ?? "—"}</Td>
              <Td>
                <Pill tone={statusTone(d.status)}>{d.status}</Pill>
                {d.settledAt && (
                  <div className="mt-1 whitespace-nowrap text-[11px] text-[var(--muted)]">
                    {when(d.settledAt)}
                  </div>
                )}
              </Td>
              <Td className="text-[11px] break-all">{d.reference ?? "—"}</Td>
              <Td>
                {d.fundingTx && <div><Tx hash={d.fundingTx} label={`in ${d.fundingTx.slice(0, 8)}…`} /></div>}
                {d.transferTx && <div><Tx hash={d.transferTx} label={`sweep ${d.transferTx.slice(0, 8)}…`} /></div>}
                {!d.fundingTx && !d.transferTx && <span className="text-[var(--muted)]">—</span>}
              </Td>
            </Row>
          ))}
        </Table>
      </div>

      <div>
        <h2 className="text-sm font-medium">Withdrawals</h2>
        <Toolbar
          q={q} onQ={setQ} placeholder="Search shareholder or destination…"
          shown={wView.length} total={m.withdrawals.length}
          onCsv={() => downloadCsv("dse-withdrawals",
            ["when", "shareholder", "email", "amount_tzs", "status", "destination", "sent",
             "withdrawal_id"],
            wView.map((w) => [w.createdAt, w.name, w.email, w.amountTzs, w.status,
              w.destination, w.sentAt, w.id]))}
        />
        <Table sort={wit.sort} onSort={wit.toggle} empty="No withdrawals match that."
          cols={[
            { key: "created", label: "When" }, { key: "who", label: "Shareholder" },
            { key: "amount", label: "Amount (TZS)", align: "right" },
            { label: "Destination" }, { key: "status", label: "Status" },
            { key: "sent", label: "Sent" },
          ]}>
          {wView.map((w) => (
            <Row key={w.id}>
              <Td className="whitespace-nowrap">{when(w.createdAt)}</Td>
              <Td>{w.name ?? w.email}</Td>
              <Td align="right" className="tnum">{tzs(w.amountTzs)}</Td>
              <Td className="text-[11.5px] break-all">{destination(w.destination)}</Td>
              <Td><Pill tone={statusTone(w.status)}>{w.status}</Pill></Td>
              <Td className="whitespace-nowrap">{when(w.sentAt)}</Td>
            </Row>
          ))}
        </Table>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function AccessTab({ rows }: { rows: Access[] }) {
  const [q, setQ] = useState("");
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const { sort, toggle } = useSort({ key: "created", dir: "desc" });

  const searched = useSearch(rows, q,
    (r) => [r.actor, r.action, r.subject, r.ip, JSON.stringify(r.detail)]);
  const filtered = searched.filter((r) =>
    (!actor || r.actor === actor) && (!action || r.action === action));
  const view = sorted(filtered, sort, (r, k) => ({
    created: r.createdAt, actor: r.actor, action: r.action, subject: r.subject,
  }[k]));

  return (
    <section className="mt-6">
      <h2 className="text-sm font-medium">Access log</h2>
      <p className="mt-1 max-w-3xl text-[12px] leading-relaxed text-[var(--muted)]">
        Every time a shareholder&apos;s file or an identity document is opened on this portal,
        by anyone, it is recorded here. Aggregate pages are not logged — a row saying somebody
        read a table of totals would bury the rows that name a person.
      </p>
      <Toolbar
        q={q} onQ={setQ} placeholder="Search actor, action, subject or address…"
        shown={view.length} total={rows.length}
        filters={[
          { label: "Who", value: actor, onChange: setActor,
            options: choices("Anyone", rows.map((r) => r.actor)) },
          { label: "What", value: action, onChange: setAction,
            options: choices("Any action", rows.map((r) => r.action)) },
        ]}
        onCsv={() => downloadCsv("dse-access-log",
          ["when", "actor", "action", "subject", "detail", "ip"],
          view.map((a) => [a.createdAt, a.actor, a.action, a.subject,
            JSON.stringify(a.detail), a.ip]))}
      />
      <Table sort={sort} onSort={toggle} empty="Nothing has been opened yet."
        cols={[
          { key: "created", label: "When" }, { key: "actor", label: "Who" },
          { key: "action", label: "What" }, { key: "subject", label: "Subject" },
          { label: "Detail" }, { label: "From" },
        ]}>
        {view.map((a) => (
          <Row key={a.id}>
            <Td className="whitespace-nowrap">{when(a.createdAt)}</Td>
            <Td><Pill tone="flat">{a.actor}</Pill></Td>
            <Td>{a.action}</Td>
            <Td className="tnum text-[11px] break-all">{a.subject ?? "—"}</Td>
            <Td className="text-[11px] break-all">
              {Object.keys(a.detail ?? {}).length
                ? Object.entries(a.detail).map(([k, v]) => (
                    <div key={k}><span className="text-[var(--muted)]">{k}</span> {String(v)}</div>
                  ))
                : "—"}
            </Td>
            <Td className="tnum text-[11px]">{a.ip ?? "—"}</Td>
          </Row>
        ))}
      </Table>
    </section>
  );
}

/* ------------------------------------------------------------------ */

/**
 * One shareholder's file.
 *
 * A panel rather than a page, because the register is the thing being worked
 * through and losing your place in it to read one row is how a supervisor
 * ends up with twelve tabs open.
 */
function CustomerFile({ file, busy, token, onClose }: {
  file: File | null; busy: boolean; token: string; onClose: () => void;
}) {
  const [shown, setShown] = useState<{ id: string; which: "doc" | "selfie" } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30 backdrop-blur-sm"
      onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}
        className="h-full w-full max-w-[760px] overflow-y-auto border-l hairline bg-[var(--bg)] p-5 sm:p-7">
        <div className="sticky -top-5 z-10 -mx-5 -mt-5 flex items-start justify-between gap-4 border-b hairline bg-[var(--bg)] px-5 pb-3 pt-5 sm:-mx-7 sm:-mt-7 sm:px-7 sm:pt-7">
          <div>
            <div className="eyebrow">Shareholder file</div>
            <h2 className="display mt-1.5 text-2xl">
              {busy ? "Opening…" : file?.user.name ?? file?.user.email ?? "—"}
            </h2>
          </div>
          <button onClick={onClose}
            className="rounded-full border hairline px-3 py-1 text-[12px] hover:surface">Close</button>
        </div>

        {file && (
          <>
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border hairline p-4">
                <div className="eyebrow">Identity</div>
                <dl className="mt-2 grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-[12.5px]">
                  <dt className="text-[var(--muted)]">Name</dt><dd>{file.user.name ?? "—"}</dd>
                  <dt className="text-[var(--muted)]">Email</dt><dd className="break-all">{file.user.email}</dd>
                  <dt className="text-[var(--muted)]">Phone</dt><dd>{file.user.phone ?? "—"}</dd>
                  <dt className="text-[var(--muted)]">Country</dt><dd>{file.user.country}</dd>
                  <dt className="text-[var(--muted)]">Document</dt><dd>{file.user.docType ?? "—"}</dd>
                  <dt className="text-[var(--muted)]">NIDA</dt>
                  <dd className="tnum break-all">{file.user.nida ?? "—"}</dd>
                  <dt className="text-[var(--muted)]">Joined</dt><dd>{day(file.user.joined)}</dd>
                  <dt className="text-[var(--muted)]">CAPX id</dt>
                  <dd className="tnum text-[11px] break-all">{file.user.userId}</dd>
                </dl>
              </div>
              <div className="rounded-2xl border hairline p-4">
                <div className="eyebrow">Verification</div>
                <div className="mt-2"><Pill tone={kycTone(file.user.kycStatus)}>{file.user.kycStatus}</Pill></div>
                <dl className="mt-2 grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-[12.5px]">
                  <dt className="text-[var(--muted)]">Decided by</dt>
                  <dd>{file.user.kycSource ?? "CAPX"}</dd>
                  <dt className="text-[var(--muted)]">Attested by</dt>
                  <dd>{file.user.kycAttestedBy ?? "—"}</dd>
                  <dt className="text-[var(--muted)]">When</dt>
                  <dd>{when(file.user.kycAttestedAt)}</dd>
                </dl>
              </div>
            </div>

            <h3 className="mt-6 text-sm font-medium">Documents filed</h3>
            <div className="mt-2 grid gap-2">
              {file.documents.map((d) => (
                <div key={d.id} className="rounded-2xl border hairline p-3.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="text-[13px] font-medium">
                      {d.docType} · <span className="tnum">{d.docNumber ?? "—"}</span>
                    </div>
                    <Pill tone={statusTone(d.status)}>{d.status}</Pill>
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--muted)]">
                    Filed {when(d.filedAt)}
                    {d.reviewedBy ? ` · reviewed by ${d.reviewedBy} ${when(d.reviewedAt)}` : ""}
                    {d.reason ? ` · ${d.reason}` : ""}
                  </div>
                  <div className="mt-2.5 flex gap-2">
                    {(["doc", "selfie"] as const).map((w) => (
                      <button key={w}
                        onClick={() => setShown((s) =>
                          s?.id === d.id && s.which === w ? null : { id: d.id, which: w })}
                        className={`rounded-full border px-3 py-1 text-[11px] font-medium ${
                          shown?.id === d.id && shown.which === w
                            ? "border-[var(--fg)] bg-[var(--fg)] text-[var(--bg)]"
                            : "hairline hover:surface"}`}>
                        {w === "doc" ? "View document" : "View selfie"}
                      </button>
                    ))}
                  </div>
                  {shown?.id === d.id && (() => {
                    /*
                     * Identity documents are not always pictures.
                     *
                     * A scanned ID is often filed as a PDF, and a PDF in an
                     * `<img>` renders as a broken image — which a supervisor
                     * would reasonably read as "CAPX does not have the
                     * document" rather than "this viewer cannot show it".
                     * The mime is on the record, so it is used.
                     */
                    const mime = shown.which === "doc" ? d.docMime : d.selfieMime;
                    const grant = shown.which === "doc" ? d.docGrant : d.selfieGrant;
                    const src = grant
                      ? `/api/dse/document?id=${encodeURIComponent(d.id)}`
                        + `&which=${shown.which}&g=${encodeURIComponent(grant)}`
                      : "";
                    const label = shown.which === "doc" ? "Identity document" : "Selfie";
                    return (
                      <div className="mt-3">
                        {mime === "application/pdf" ? (
                          <object data={src} type="application/pdf" aria-label={label}
                            className="h-[480px] w-full rounded-xl border hairline">
                            <a href={src} className="text-[12px] underline underline-offset-2">
                              Open the {label.toLowerCase()} (PDF)
                            </a>
                          </object>
                        ) : (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={src} alt={label}
                            className="max-h-[420px] w-full rounded-xl border hairline object-contain" />
                        )}
                        <p className="mt-1.5 text-[11px] text-[var(--muted)]">
                          This view has been recorded in the access log.
                        </p>
                      </div>
                    );
                  })()}
                </div>
              ))}
              {!file.documents.length && (
                <p className="text-[12px] text-[var(--muted)]">No documents on file.</p>
              )}
            </div>

            <h3 className="mt-6 text-sm font-medium">Holdings</h3>
            <Table cols={[
              { label: "Security" }, { label: "Held", align: "right" },
              { label: "Bought", align: "right" }, { label: "Sold", align: "right" },
            ]} empty="None.">
              {file.positions.map((p) => (
                <Row key={p.symbol}>
                  <Td className="font-medium">{p.symbol}</Td>
                  <Td align="right" className="tnum">{qty(p.qty)}</Td>
                  <Td align="right" className="tnum">{qty(p.bought)}</Td>
                  <Td align="right" className="tnum">{qty(p.sold)}</Td>
                </Row>
              ))}
            </Table>

            <h3 className="mt-6 text-sm font-medium">Orders</h3>
            <Table cols={[
              { label: "When" }, { label: "Side" }, { label: "Security" },
              { label: "Quantity", align: "right" }, { label: "Price", align: "right" },
              { label: "TZS", align: "right" }, { label: "Status" }, { label: "Reference" },
            ]} empty="None.">
              {file.orders.map((t) => (
                <Row key={t.id}>
                  <Td className="whitespace-nowrap">{when(t.createdAt)}</Td>
                  <Td>{t.side}</Td>
                  <Td className="font-medium">{t.symbol}</Td>
                  <Td align="right" className="tnum">{t.qty === null ? "—" : qty(t.qty)}</Td>
                  <Td align="right" className="tnum">{t.price === null ? "—" : tzs(t.price)}</Td>
                  <Td align="right" className="tnum">{t.amountTzs === null ? "—" : tzs(t.amountTzs)}</Td>
                  <Td><Pill tone={statusTone(t.status)}>{t.status}</Pill></Td>
                  <Td>
                    <Ref value={t.reference} />
                    {t.txHash && <div className="mt-1"><Tx hash={t.txHash} /></div>}
                  </Td>
                </Row>
              ))}
            </Table>

            <h3 className="mt-6 text-sm font-medium">Money</h3>
            <Table cols={[
              { label: "When" }, { label: "Kind" }, { label: "Amount (TZS)", align: "right" },
              { label: "Status" }, { label: "Detail" }, { label: "On chain" },
            ]} empty="None.">
              {[
                ...file.deposits.map((d) => ({ ...d, kind: "deposit" as const })),
                ...file.withdrawals.map((w) => ({ ...w, kind: "withdrawal" as const })),
              ]
                .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
                .map((r) => (
                  <Row key={r.id}>
                    <Td className="whitespace-nowrap">{when(r.createdAt)}</Td>
                    <Td>{r.kind}</Td>
                    <Td align="right" className="tnum">{tzs(r.amountTzs)}</Td>
                    <Td><Pill tone={statusTone(r.status)}>{r.status}</Pill></Td>
                    <Td className="text-[11px] break-all">
                      {"destination" in r ? r.destination : [r.route, r.reference].filter(Boolean).join(" · ") || "—"}
                    </Td>
                    <Td>
                      {"fundingTx" in r && (r.fundingTx || r.transferTx)
                        ? <>
                            {r.fundingTx && <div><Tx hash={r.fundingTx} /></div>}
                            {r.transferTx && <div><Tx hash={r.transferTx} /></div>}
                          </>
                        : <span className="text-[var(--muted)]">—</span>}
                    </Td>
                  </Row>
                ))}
            </Table>

            <h3 className="mt-6 text-sm font-medium">Ledger</h3>
            <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--muted)]">
              The entries every other figure in this file is derived from, in shares and
              shillings.
            </p>
            <Table cols={[
              { label: "When" }, { label: "Kind" }, { label: "Asset" },
              { label: "Amount", align: "right" }, { label: "Reference" },
            ]} empty="None.">
              {file.ledger.map((l) => (
                <Row key={l.id}>
                  <Td className="whitespace-nowrap">{when(l.createdAt)}</Td>
                  <Td>{l.kind}</Td>
                  <Td className="font-medium">{l.asset}</Td>
                  <Td align="right"
                    className={`tnum ${l.amount < 0 ? "text-[var(--color-down)]" : ""}`}>
                    {l.asset === "TZS" ? tzs(l.amount) : qty(l.amount)}
                  </Td>
                  <Td className="tnum text-[11px] break-all">{l.ref ?? "—"}</Td>
                </Row>
              ))}
            </Table>
          </>
        )}
      </div>
    </div>
  );
}
