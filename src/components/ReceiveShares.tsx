"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { useCapimonAccount } from "@/lib/useCapimonAccount";

/**
 * Bringing US shares in from your own wallet.
 *
 * Two steps, because the chain does the moving and CAPX only does the
 * crediting: the customer sends the token to the CAPX address from a wallet
 * they have linked, then pastes the transaction hash here. Nothing is
 * credited on the strength of the form — the hash is read from Base and the
 * shares counted are the ones it actually carried.
 *
 * Shown whether or not anything is held yet, because this is one of the ways
 * to come to hold something.
 */

type Details = { deposit_address: string | null; linked_wallets: string[];
                 securities: { symbol: string; ticker: string; token: string }[] };

export function ReceiveShares() {
  const { t } = useT();
  const { refresh } = useCapimonAccount();

  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<Details | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [hash, setHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [result, setResult] = useState<{ status: string; qty: number; ticker: string;
                                         waitingFor: string | null } | null>(null);

  const load = async () => {
    setOpen(true); setLoadErr(null);
    try {
      const r = await fetch("/api/account/transfer/deposit", { cache: "no-store" });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error ?? t("Could not load the deposit details."));
      setDetails(j);
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : t("Could not reach the server."));
    }
  };

  const claim = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/account/transfer/deposit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tx_hash: hash.trim() }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error ?? t("That deposit could not be credited."));
      setResult({ status: j.status, qty: j.qty, ticker: j.ticker, waitingFor: j.waiting_for ?? null });
      setHash("");
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("Could not reach the server."));
    } finally { setBusy(false); }
  };

  if (!open) {
    return (
      <button
        onClick={() => void load()}
        className="mt-3 w-full rounded-2xl border hairline px-3.5 py-2.5 text-left text-[13px] transition-colors hover:surface"
      >
        {t("Receive shares from your wallet")}
        <span className="ml-1 text-[var(--muted)]">{t("— US shares you hold on Base")}</span>
      </button>
    );
  }

  const hashOk = /^0x[0-9a-fA-F]{64}$/.test(hash.trim());
  const pretty = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 8 });

  return (
    <section className="mt-3 rounded-2xl border hairline p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div className="eyebrow">{t("Receive shares")}</div>
        <button onClick={() => { setOpen(false); setResult(null); setErr(null); }}
                className="text-xs text-[var(--muted)] hover:text-[var(--fg)]">
          {t("Close")}
        </button>
      </div>

      {loadErr ? (
        <p className="mt-3 text-xs text-[var(--color-down)]">{loadErr}</p>
      ) : !details ? (
        <p className="mt-3 text-[13px] text-[var(--muted)]">{t("Loading…")}</p>
      ) : details.linked_wallets.length === 0 ? (
        <p className="mt-3 text-[13px] text-[var(--muted)]">
          {t("Link the wallet you will send from first, so CAPX knows the shares are yours.")}{" "}
          <a href="/settings" className="underline underline-offset-2">{t("Link a wallet in Settings")}</a>
        </p>
      ) : !details.deposit_address ? (
        <p className="mt-3 text-[13px] text-[var(--muted)]">
          {t("Deposits are not available right now. Try again later.")}
        </p>
      ) : result ? (
        <div className="mt-3">
          <p className="text-sm">
            {result.status === "credited"
              ? <>{t("Credited")} <b>{pretty(result.qty)} {result.ticker}</b>.</>
              : <>{t("Found")} <b>{pretty(result.qty)} {result.ticker}</b>. {t("It is credited automatically in a few minutes, once Base settles it on Ethereum.")}</>}
          </p>
          <button onClick={() => setResult(null)}
                  className="mt-3 rounded-full border hairline px-4 py-1.5 text-xs">
            {t("Receive more")}
          </button>
        </div>
      ) : (
        <>
          <ol className="mt-3 grid gap-2 text-[13px]">
            <li>
              <span className="text-[var(--muted)]">1.</span>{" "}
              {t("From one of your linked wallets, send the shares on Base to:")}
              <div className="mt-1.5 flex items-center gap-2">
                <code className="tnum min-w-0 flex-1 break-all rounded-xl border hairline px-3 py-2 font-mono text-xs">
                  {details.deposit_address}
                </code>
                <button
                  onClick={() => {
                    void navigator.clipboard?.writeText(details.deposit_address!).then(() => {
                      setCopied(true); setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                  className="shrink-0 rounded-full border hairline px-3 py-1.5 text-xs">
                  {copied ? t("Copied") : t("Copy")}
                </button>
              </div>
              <span className="mt-1 block text-[11px] text-[var(--muted)]">
                {t("Linked:")} {details.linked_wallets.map((w) => `${w.slice(0, 6)}…${w.slice(-4)}`).join(", ")}
              </span>
            </li>
            <li>
              <span className="text-[var(--muted)]">2.</span>{" "}
              {t("Paste the transaction hash from your wallet:")}
              <input
                value={hash} onChange={(e) => setHash(e.target.value)}
                placeholder="0x…" spellCheck={false} autoComplete="off"
                className="mt-1.5 w-full rounded-xl border hairline bg-transparent px-3.5 py-2.5 font-mono text-xs outline-none focus:border-[var(--color-accent)]"
              />
            </li>
          </ol>

          <button
            onClick={() => void claim()} disabled={busy || !hashOk}
            className="mt-3 w-full rounded-full bg-[var(--fg)] py-2.5 text-sm font-medium text-[var(--bg)] disabled:opacity-40"
          >
            {busy ? t("Checking…") : t("Credit my shares")}
          </button>

          <p className="mt-2.5 text-[11px] leading-relaxed text-[var(--muted)]">
            {t("US shares only (e.g. AAPLc, NVDAc), one security per transaction, sent directly from your wallet — not through a swap or an exchange. Anything else sent to this address cannot be credited automatically. Shares brought in carry no cost basis, because CAPX cannot know what you paid elsewhere.")}
          </p>
          {err && <p className="mt-2 text-xs text-[var(--color-down)]">{err}</p>}
        </>
      )}
    </section>
  );
}
