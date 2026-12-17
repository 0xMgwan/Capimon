"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { useCapimonAccount } from "@/lib/useCapimonAccount";
import { BY_SYMBOL } from "@/lib/assets";

/**
 * Sending shares to somebody else on CAPX, or out to a wallet.
 *
 * Offered only to people who hold something, because a send form on an empty
 * portfolio is an invitation to an error message.
 *
 * Two destinations, chosen up front because they are different acts. To a
 * CAPX account the claim moves and the shares stay in custody. To a wallet
 * the token itself leaves, on Base, and CAPX no longer holds it — US shares
 * only for now, so only those are offered in that mode, and only to a wallet
 * the customer has linked by signature. Those are offered as choices rather
 * than a box to paste into, because a pasted address is how shares get sent
 * to the wrong one.
 *
 * The confirm step is deliberate. A send is the one thing here that cannot be
 * undone by doing the opposite — a wrong buy can be sold back, a wrong send
 * needs the recipient's goodwill, and a wrong address has no recipient at
 * all — so it names where the shares are going before it happens rather than
 * afterwards in a toast.
 */

type Position = { symbol: string; ticker: string; qty: number };
type Mode = "account" | "wallet";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function SendShares({ positions }: { positions: Position[] }) {
  const { t } = useT();
  const { refresh } = useCapimonAccount();

  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("account");
  const [symbol, setSymbol] = useState("");
  const [to, setTo] = useState("");
  const [qty, setQty] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /* Made when the customer confirms, so a retry is the same withdrawal. */
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [done, setDone] = useState<{ qty: number; ticker: string; to: string; explorer?: string } | null>(null);
  /* Linked wallets, loaded the first time wallet mode is opened. */
  const [linked, setLinked] = useState<string[] | null>(null);

  useEffect(() => {
    if (mode !== "wallet" || linked !== null) return;
    let live = true;
    fetch("/api/account/transfer/deposit", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (live) setLinked(j.ok ? j.linked_wallets ?? [] : []); })
      .catch(() => { if (live) setLinked([]); });
    return () => { live = false; };
  }, [mode, linked]);

  const held = positions.filter((p) => p.qty > 0);
  if (!held.length) return null;

  /* A wallet send is US shares only, so that mode offers nothing else. */
  const usHeld = held.filter((p) => !!BY_SYMBOL[p.symbol.toLowerCase()]);
  const holdings = mode === "wallet" ? usHeld : held;

  const chosen = holdings.find((p) => p.symbol === symbol) ?? holdings[0];
  const amount = Number(qty);
  const tooMuch = !!chosen && Number.isFinite(amount) && amount > chosen.qty;
  const address = to.trim();
  const addressOk = mode === "account"
    || (ADDRESS.test(address) && !!linked?.some((w) => w.toLowerCase() === address.toLowerCase()));
  const ready = !!chosen && !!address && addressOk
    && Number.isFinite(amount) && amount > 0 && !tooMuch;

  const reset = () => { setTo(""); setQty(""); setNote(""); setConfirmKey(null); };

  const switchMode = (m: Mode) => {
    setMode(m); setSymbol(""); setTo(""); setQty(""); setConfirmKey(null); setErr(null);
  };

  const sendToAccount = async () => {
    const r = await fetch("/api/account/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: address, security: chosen.symbol, qty: amount, note }),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error ?? t("That transfer did not go through."));
    setDone({ qty: j.qty, ticker: chosen.ticker,
      to: j.to?.username ? `@${j.to.username}` : j.to?.email ?? address });
  };

  const sendToWallet = async (key: string) => {
    const r = await fetch("/api/account/transfer/wallet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to_address: address, security: chosen.symbol, qty: amount, key }),
    });
    const j = await r.json();
    if (!j.ok) {
      /*
       * The server answered, so this key is spent: a failure was refunded
       * under it and a retry would read as a duplicate. Back to the form, and
       * the next confirm makes a fresh one. Only a dropped connection (the
       * fetch throwing above) keeps the key, so that retry is the same send.
       */
      setConfirmKey(null);
      throw new Error(j.error ?? t("That transfer did not go through."));
    }
    setDone({ qty: j.qty, ticker: j.ticker ?? chosen.ticker,
      to: `${j.to_address.slice(0, 6)}…${j.to_address.slice(-4)}`, explorer: j.explorer });
  };

  const send = async () => {
    setBusy(true); setErr(null);
    try {
      if (mode === "wallet") await sendToWallet(confirmKey ?? crypto.randomUUID());
      else await sendToAccount();
      reset();
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("Could not reach the server."));
    } finally { setBusy(false); }
  };

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="mt-3 w-full rounded-2xl border hairline px-3.5 py-2.5 text-left text-[13px] transition-colors hover:surface"
      >
        {t("Send shares to someone")}
        <span className="ml-1 text-[var(--muted)]">
          {t("— to a CAPX account, or US shares to your own wallet")}
        </span>
      </button>
    );
  }

  return (
    <section className="mt-3 rounded-2xl border hairline p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div className="eyebrow">{t("Send shares")}</div>
        <button onClick={() => { setOpen(false); setDone(null); setErr(null); setConfirmKey(null); }}
                className="text-xs text-[var(--muted)] hover:text-[var(--fg)]">
          {t("Close")}
        </button>
      </div>

      {done ? (
        <div className="mt-3">
          <p className="text-sm">
            {t("Sent")} <b>{done.qty.toLocaleString(undefined, { maximumFractionDigits: 8 })} {done.ticker}</b>{" "}
            {t("to")} {done.to}.
          </p>
          {done.explorer && (
            <a href={done.explorer} target="_blank" rel="noreferrer"
               className="mt-1 block text-xs underline underline-offset-2 text-[var(--muted)]">
              {t("View the transaction on Basescan")}
            </a>
          )}
          <button onClick={() => setDone(null)}
                  className="mt-3 rounded-full border hairline px-4 py-1.5 text-xs">
            {t("Send more")}
          </button>
        </div>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-2 gap-1 rounded-full border hairline p-1 text-xs">
            {(["account", "wallet"] as const).map((m) => (
              <button key={m} onClick={() => switchMode(m)}
                      className={`rounded-full py-1.5 transition-colors ${
                        mode === m ? "bg-[var(--fg)] text-[var(--bg)]" : "hover:surface"}`}>
                {m === "account" ? t("CAPX account") : t("External wallet")}
              </button>
            ))}
          </div>

          {!chosen ? (
            <p className="mt-3 text-[13px] text-[var(--muted)]">
              {t("Only US shares can be sent to a wallet for now, and you do not hold any.")}
            </p>
          ) : confirmKey ? (
            <div className="mt-3">
              <p className="text-sm">
                {t("Send")} <b>{amount.toLocaleString(undefined, { maximumFractionDigits: 8 })} {chosen.ticker}</b>{" "}
                {t("to this wallet on Base?")}
              </p>
              <p className="tnum mt-2 break-all rounded-xl border hairline px-3 py-2 font-mono text-xs">
                {address}
              </p>
              <p className="mt-2 text-[11px] leading-relaxed text-[var(--color-down)]">
                {t("Make sure this wallet can hold tokens on Base. Shares sent onchain cannot be recalled.")}
              </p>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button onClick={() => setConfirmKey(null)} disabled={busy}
                        className="rounded-full border hairline py-2.5 text-sm disabled:opacity-40">
                  {t("Back")}
                </button>
                <button onClick={() => void send()} disabled={busy}
                        className="rounded-full bg-[var(--fg)] py-2.5 text-sm font-medium text-[var(--bg)] disabled:opacity-40">
                  {busy ? t("Sending…") : t("Confirm and send")}
                </button>
              </div>
              {err && <p className="mt-2 text-xs text-[var(--color-down)]">{err}</p>}
            </div>
          ) : (
            <>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {holdings.map((p) => (
                  <button
                    key={p.symbol}
                    onClick={() => { setSymbol(p.symbol); setQty(""); }}
                    className={`rounded-full border hairline px-3 py-1 text-xs transition-colors ${
                      chosen.symbol === p.symbol ? "bg-[var(--fg)] text-[var(--bg)]" : "hover:surface"}`}
                  >
                    {p.ticker}
                  </button>
                ))}
              </div>

              {mode === "wallet" ? (
                <div className="mt-3">
                  <span className="text-[11px] uppercase tracking-wide text-[var(--muted)]">
                    {t("To your wallet")}
                  </span>
                  {linked === null ? (
                    <p className="mt-1 text-[13px] text-[var(--muted)]">{t("Loading…")}</p>
                  ) : linked.length === 0 ? (
                    <p className="mt-1 text-[13px] text-[var(--muted)]">
                      {t("Link a wallet first, so CAPX knows it is yours.")}{" "}
                      <a href="/settings" className="underline underline-offset-2">{t("Link a wallet in Settings")}</a>
                    </p>
                  ) : (
                    <div className="mt-1 grid gap-1.5">
                      {linked.map((w) => (
                        <button key={w} onClick={() => setTo(w)}
                                className={`rounded-xl border hairline px-3.5 py-2.5 text-left font-mono text-xs transition-colors ${
                                  address.toLowerCase() === w.toLowerCase()
                                    ? "bg-[var(--fg)] text-[var(--bg)]" : "hover:surface"}`}>
                          {w}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <label className="mt-3 block">
                  <span className="text-[11px] uppercase tracking-wide text-[var(--muted)]">
                    {t("To")}
                  </span>
                  <input
                    value={to} onChange={(e) => setTo(e.target.value)}
                    placeholder={t("Their email or @handle")}
                    className="mt-1 w-full rounded-xl border hairline bg-transparent px-3.5 py-2.5 text-sm outline-none focus:border-[var(--color-accent)]"
                  />
                </label>
              )}

              <label className="mt-3 block">
                <span className="flex items-baseline justify-between text-[11px] uppercase tracking-wide text-[var(--muted)]">
                  <span>{t("Shares")}</span>
                  <button
                    onClick={() => setQty(String(chosen.qty))}
                    className="tnum normal-case tracking-normal underline underline-offset-2"
                  >
                    {t("All")} {chosen.qty.toLocaleString(undefined, { maximumFractionDigits: 8 })}
                  </button>
                </span>
                <input
                  value={qty} onChange={(e) => setQty(e.target.value.replace(/[^\d.]/g, ""))}
                  inputMode="decimal" placeholder="0"
                  className="tnum mt-1 w-full rounded-xl border hairline bg-transparent px-3.5 py-2.5 text-sm outline-none focus:border-[var(--color-accent)]"
                />
                {tooMuch && (
                  <span className="mt-1 block text-[11px] text-[var(--color-down)]">
                    {t("You hold")} {chosen.qty.toLocaleString(undefined, { maximumFractionDigits: 8 })}.
                  </span>
                )}
              </label>

              {mode === "account" && (
                <input
                  value={note} onChange={(e) => setNote(e.target.value)}
                  placeholder={t("Note, optional")}
                  maxLength={280}
                  className="mt-3 w-full rounded-xl border hairline bg-transparent px-3.5 py-2.5 text-sm outline-none focus:border-[var(--color-accent)]"
                />
              )}

              <button
                onClick={() => {
                  if (mode === "wallet") { setErr(null); setConfirmKey(crypto.randomUUID()); }
                  else void send();
                }}
                disabled={busy || !ready}
                className="mt-3 w-full rounded-full bg-[var(--fg)] py-2.5 text-sm font-medium text-[var(--bg)] disabled:opacity-40"
              >
                {busy ? t("Sending…") : mode === "wallet" ? t("Review") : t("Send")}
              </button>

              <p className="mt-2.5 text-[11px] leading-relaxed text-[var(--muted)]">
                {mode === "wallet"
                  ? t("The shares leave CAPX as a token on Base and you hold them in that wallet yourself. Nothing is sold, so no gain is booked. No CAPX fee; we pay the network fee. This cannot be undone.")
                  : t("They need a verified CAPX account. Shares arrive at the price you paid, so you book no gain and they continue from your cost. This cannot be undone — only they can send them back.")}
              </p>
              {err && <p className="mt-2 text-xs text-[var(--color-down)]">{err}</p>}
            </>
          )}
        </>
      )}
    </section>
  );
}
