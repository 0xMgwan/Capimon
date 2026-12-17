import "server-only";
import postgres from "postgres";

/**
 * Postgres for the custodial ledger.
 *
 * CAPX holds client balances for nTZS users, so this is a system of record
 * for other people's money — every write goes through an append-only entry
 * table rather than mutating a balance in place.
 *
 * Works with any Postgres connection string (Neon, Supabase, Vercel Postgres).
 * Absent DATABASE_URL, custodial features report "not configured" rather than
 * failing obscurely; self-custody trading is unaffected.
 */

const URL = process.env.DATABASE_URL ?? "";
export const dbConfigured = URL.length > 0;

/**
 * Which server the ledger actually lives on, host only.
 *
 * Worth reporting because the answer was not written down anywhere: the
 * connection string is a sensitive Vercel variable, which cannot be read
 * back once set, so when the database started refusing connections there was
 * no way to tell from the outside whose quota had been hit. The host is not
 * a secret — it is the one part of the string that identifies the provider
 * without identifying the account — so health reports it and the credentials
 * stay where they are.
 */
export function dbHost(): string | null {
  if (!dbConfigured) return null;
  let host: string;
  try {
    host = new globalThis.URL(URL).hostname;
  } catch {
    return null;
  }
  if (!host) return null;

  /*
   * The endpoint's own label is dropped, because health is public.
   *
   * "ep-xxxx-1234.eu-central-1.aws.neon.tech" names one specific compute and
   * publishing it invites traffic at it; "*.eu-central-1.aws.neon.tech" says
   * Neon, which is the whole question, and names nothing that can be aimed
   * at. A bare host with two labels is already generic and is left alone.
   */
  const labels = host.split(".");
  return labels.length > 2 ? `*.${labels.slice(1).join(".")}` : host;
}

let client: ReturnType<typeof postgres> | null = null;

export function db() {
  if (!dbConfigured) throw new Error("DATABASE_URL is not configured");
  if (!client) {
    client = postgres(URL, {
      max: 5,
      idle_timeout: 20,
      // Serverless platforms recycle connections aggressively.
      connect_timeout: 10,
      prepare: false,
      onnotice: logNotice,
    });
  }
  return client;
}

/*
 * Postgres codes for "it was already there", which is the answer every
 * `if not exists` in migrate() is asking for and getting.
 */
const EXPECTED_NOTICES = new Set([
  "42P07", // relation (table or index) already exists
  "42P06", // schema already exists
  "42710", // object: constraint, type, trigger
  "42701", // column already exists
  "42P16", // invalid table definition, raised by some IF NOT EXISTS paths
]);

/**
 * Postgres notices, minus the ones migrate() asks for on purpose.
 *
 * The schema is created on first use, so every cold start re-issues roughly
 * a hundred `create ... if not exists` statements and Postgres narrates each
 * one it skips. postgres.js prints those by default, so a single request on
 * a fresh instance filled the log with a hundred lines of "relation
 * \"deposits_status_idx\" already exists, skipping" — which is the system
 * working exactly as intended, reported as if it were news.
 *
 * The cost was not the volume. It was that production logs became unusable
 * for finding anything: when a partner application needed tracing, there was
 * nothing to search through but this.
 *
 * Anything that is not an expected duplicate still prints. A notice about a
 * truncated identifier or a deprecated cast is worth seeing, and silencing
 * the channel wholesale would trade a loud log for a blind one.
 */
export function logNotice(n: { severity?: string; code?: string; message?: string }) {
  if (n?.code && EXPECTED_NOTICES.has(n.code)) return;
  console.warn(`postgres ${n?.severity ?? "NOTICE"} ${n?.code ?? ""}: ${n?.message ?? ""}`.trim());
}

let migrated: Promise<void> | null = null;

/**
 * Schema is created on first use rather than through a migration runner, so a
 * fresh deployment is a connection string and nothing else.
 *
 * Money is stored as exact integers — micro-USDC (1e-6) and whole shillings —
 * never floats. Share quantities are numeric with the B20 token's 8 decimals.
 */
export async function migrate() {
  if (!migrated) {
    migrated = (async () => {
      const sql = db();
      // Everything lives in its own schema so CAPX can share a database with
      // anything else without either side colliding.
      //
      // Deployments created before the rename still hold a `capimon` schema with
      // live rows in it. Move it rather than creating an empty one beside it —
      // an orphaned schema would read as a wiped ledger.
      const [legacy] = await sql<{ exists: boolean }[]>`
        select
          exists(select 1 from information_schema.schemata where schema_name = 'capimon')
          and not exists(select 1 from information_schema.schemata where schema_name = 'capx')
          as exists`;
      if (legacy?.exists) await sql`alter schema capimon rename to capx`;
      await sql`create schema if not exists capx`;
      await sql`
        create table if not exists capx.users (
          id             uuid primary key default gen_random_uuid(),
          email          text not null unique,
          password_hash  text not null,
          name           text,
          phone          text,
          country        text not null default 'TZ',
          ntzs_user_id   text,
          nida_number    text,
          is_admin       boolean not null default false,
          kyc_status     text not null default 'none',
          created_at     timestamptz not null default now()
        )`;
      await sql`
        create table if not exists capx.sessions (
          token       text primary key,
          user_id     uuid not null references capx.users(id) on delete cascade,
          /* password | wallet — how this session was opened. A session opened
             by signing from a wallet ends when that wallet disconnects; one
             opened with a password is unaffected by any of that. */
          via         text not null default 'password',
          created_at  timestamptz not null default now(),
          expires_at  timestamptz not null
        )`;
      // Case-insensitive uniqueness: two people cannot hold the same handle in
      // different capitalisations.
      await sql`
        create table if not exists capx.ledger_entries (
          id           bigserial primary key,
          user_id      uuid not null references capx.users(id) on delete cascade,
          kind         text not null,
          asset        text not null,
          amount       numeric(38,8) not null,
          ref          text,
          metadata     jsonb not null default '{}'::jsonb,
          created_at   timestamptz not null default now()
        )`;
      // One row per external reference makes every money-moving write idempotent.
      /*
       * Companies that resell CAPX to their own customers.
       *
       * A partner is a business with an API key, not a person with a login.
       * Their customers become ordinary CAPX users carrying a partner_id, so
       * every balance, every order and every share they hold passes through
       * exactly the same ledger, custody and solvency checks as a customer who
       * signed up directly. There is no second book and no parallel path —
       * which is the only reason this can be offered at all.
       */
      await sql`
        create table if not exists capx.partners (
          id             uuid primary key default gen_random_uuid(),
          name           text not null,
          slug           text not null,
          /* pending | approved | suspended | rejected */
          status         text not null default 'pending',
          contact_name   text,
          contact_email  text not null,
          contact_phone  text,
          company_reg    text,
          country        text not null default 'TZ',
          website        text,
          /* What they intend to build, in their own words. Read at approval. */
          use_case       text,
          expected_users integer,
          /* Their share of the platform fee on orders they bring, in bps. */
          fee_bps        integer not null default 0,
          /* Ceilings, nullable, same meaning as everywhere else here: unset
             means no limit agreed and nothing refused on that ground. */
          max_order_tzs  numeric(38,2),
          max_daily_tzs  numeric(38,2),
          webhook_url    text,
          webhook_secret text,
          notes          text,
          created_at     timestamptz not null default now(),
          reviewed_at    timestamptz,
          reviewed_by    text
        )`;

      /*
       * An existing CAPX customer letting a partner act for them.
       *
       * A person who signed up here directly cannot simply be claimed by a
       * partner — POST /v1/users refuses an email already on CAPX, and must,
       * because adopting an account on a caller's say-so would hand them
       * somebody else's balance and holdings.
       *
       * But a real person with a CAPX account should be able to reach it from
       * inside NEDApay, so this is the consent. The partner asks, the account
       * holder is emailed a code, and the link exists only once they have
       * typed it back. The decision is the customer's, taken in a channel the
       * partner does not control.
       *
       * Deliberately separate from users.partner_id. That column records who
       * introduced a customer and stays null for somebody who came to CAPX
       * directly — reclassifying them as a partner's customer because they
       * granted access would be a different and untrue claim. A link is an
       * access grant, it is revocable, and there can be several.
       */
      await sql`
        create table if not exists capx.partner_links (
          id           uuid primary key default gen_random_uuid(),
          partner_id   uuid not null references capx.partners(id) on delete cascade,
          user_id      uuid not null references capx.users(id) on delete cascade,
          /* The partner's own id for this person. */
          reference    text not null,
          /* pending | active | revoked | expired */
          status       text not null default 'pending',
          /* Only the hash of the code is kept, so a leaked row is not a key. */
          code_hash    text,
          expires_at   timestamptz,
          attempts     integer not null default 0,
          requested_by text,
          consented_at timestamptz,
          revoked_at   timestamptz,
          revoked_by   text,
          created_at   timestamptz not null default now()
        )`;

      /*
       * Keys, in their own table so they can be rotated.
       *
       * Only the hash is stored, so a key is readable exactly once — at the
       * moment it is issued. A partner who loses one rotates it; nobody,
       * including CAPX, can recover it. Live and test are separate rows so a
       * partner can integrate against test without a key that moves money.
       */
      await sql`
        create table if not exists capx.partner_keys (
          id          uuid primary key default gen_random_uuid(),
          partner_id  uuid not null references capx.partners(id) on delete cascade,
          /* live | test */
          mode        text not null default 'test',
          label       text,
          key_hash    text not null,
          /* The visible stub, so a dashboard can say which key is which. */
          key_prefix  text not null,
          last_used_at timestamptz,
          created_at  timestamptz not null default now(),
          revoked_at  timestamptz
        )`;

      /*
       * A partner's request, remembered by its key.
       *
       * Partners retry. Without this a dropped response on an order means
       * either a customer who was charged twice or a partner afraid to retry
       * at all, and both are worse than a table.
       */
      await sql`
        create table if not exists capx.partner_requests (
          id             uuid primary key default gen_random_uuid(),
          partner_id     uuid not null references capx.partners(id) on delete cascade,
          idempotency_key text not null,
          route          text not null,
          status_code    integer not null,
          response       jsonb not null,
          created_at     timestamptz not null default now()
        )`;

      /* What was sent to a partner's webhook, and whether it landed. */
      await sql`
        create table if not exists capx.partner_events (
          id          uuid primary key default gen_random_uuid(),
          partner_id  uuid not null references capx.partners(id) on delete cascade,
          kind        text not null,
          payload     jsonb not null default '{}'::jsonb,
          delivered   boolean not null default false,
          attempts    integer not null default 0,
          last_error  text,
          created_at  timestamptz not null default now(),
          delivered_at timestamptz
        )`;

      /*
       * The other side of a trade.
       *
       * capx.ledger_entries records what a person is owed, and that is the
       * only thing thirty-odd queries in this codebase read it for. Adding
       * CAPX's own legs to it would silently change every one of those sums —
       * liabilities, solvency, the claim gap, the daily net flow — so the
       * house side of a trade is written here instead, keyed to the same
       * trade id.
       *
       * It is one journal in two tables rather than two books: recordTrade
       * refuses to write anything at all unless every asset across both sides
       * nets to zero, which is the property that was missing. Splitting it
       * this way buys that guarantee without putting a migration through
       * every aggregate query in the application on the same day.
       */
      await sql`
        create table if not exists capx.journal_legs (
          id         bigserial primary key,
          trade_id   text not null,
          /* inventory | fee | float | provider — whose side of the house. */
          account    text not null,
          asset      text not null,
          amount     numeric(38,8) not null,
          ref        text,
          metadata   jsonb not null default '{}'::jsonb,
          created_at timestamptz not null default now()
        )`;

      await sql`
        create table if not exists capx.orders (
          id            uuid primary key default gen_random_uuid(),
          user_id       uuid not null references capx.users(id) on delete cascade,
          side          text not null,
          symbol        text not null,
          usdc_amount   numeric(38,6),
          qty           numeric(38,8),
          status        text not null default 'pending',
          tx_hash       text,
          price         numeric(38,6),
          fee_usdc      numeric(38,6) not null default 0,
          error         text,
          created_at    timestamptz not null default now(),
          settled_at    timestamptz
        )`;
      // Deposits land in one omnibus nTZS wallet, so the only record of who sent
      // what is this table. It is the attribution, and it is written before the
      // money is asked for.
      await sql`
        create table if not exists capx.deposits (
          id             uuid primary key default gen_random_uuid(),
          user_id        uuid not null references capx.users(id) on delete cascade,
          ntzs_deposit_id text unique,
          amount_tzs     integer not null,
          phone          text not null,
          status         text not null default 'pending',
          usdc_credited  numeric(38,6),
          error          text,
          -- Reconciliation trail: every upstream reference this deposit touched,
          -- so a row can be matched against nTZS without guesswork.
          ntzs_status    text,
          ntzs_reference text,
          swap_ref       text,
          transfer_tx    text,
          rate_tzs_usdc  numeric(38,8),
          metadata       jsonb not null default '{}'::jsonb,
          created_at     timestamptz not null default now(),
          settled_at     timestamptz
        )`;

      // What happened to someone's money while they were not looking. Settling
      // runs on a cron, so without this the only way to learn a deposit landed
      // was to keep the page open and watch a number change.
      await sql`
        create table if not exists capx.notifications (
          id          bigserial primary key,
          user_id     uuid not null references capx.users(id) on delete cascade,
          kind        text not null,
          title       text not null,
          body        text,
          /* Unique per event, so a cron that runs twice cannot notify twice. */
          ref         text,
          /* Where tapping this should land. Stored, not only pushed: a row in
             the bell that says something happened and then refuses to show it
             is a worse answer than no row. */
          url         text,
          /* The handle behind it, where a person caused it — so a mention can
             wear their face rather than a generic warning triangle. */
          actor       text,
          read_at     timestamptz,
          created_at  timestamptz not null default now()
        )`;

      /*
       * Tokenised securities: a custody attestation, and the tokens issued
       * against it.
       *
       * Kept apart from `deposits` and `orders` on purpose. Those describe
       * CAPX holding money for a customer; these describe a claim on a share
       * somebody else is holding in a vault, and conflating the two would make
       * the backing question impossible to answer cleanly.
       */
      await sql`
        create table if not exists capx.custody_attestations (
          id           uuid primary key default gen_random_uuid(),
          security     text not null,
          custodian    text not null,
          quantity     numeric(38,8) not null,
          locked       numeric(38,8) not null,
          doc_ref      text,
          /* Evidence goes stale: a statement from six months ago does not say
             the shares are there today. */
          issued_at    timestamptz not null default now(),
          expires_at   timestamptz not null,
          status       text not null default 'pending',
          approved_by  text,
          approved_at  timestamptz,
          /* Signature and signer, empty until a custodian signs its own
             attestations. The column exists now so that day needs no migration. */
          signature    text,
          signer       text,
          metadata     jsonb not null default '{}'::jsonb,
          created_at   timestamptz not null default now()
        )`;

      await sql`
        create table if not exists capx.securities (
          symbol        text primary key,
          name          text not null,
          token_address text,
          decimals      int not null default 2,
          chain_id      int not null default 84532,
          status        text not null default 'draft',
          metadata      jsonb not null default '{}'::jsonb,
          created_at    timestamptz not null default now()
        )`;

      // Every mint and burn, so issuance is auditable end to end (Rule 10).
      await sql`
        create table if not exists capx.issuance_events (
          id             uuid primary key default gen_random_uuid(),
          security       text not null,
          kind           text not null,        -- mint | burn
          quantity       numeric(38,8) not null,
          attestation_id uuid references capx.custody_attestations(id),
          tx_hash        text,
          actor          text,
          created_at     timestamptz not null default now()
        )`;

      /*
       * A request to create or retire tokens, separate from the issuance log.
       *
       * The log records what happened on-chain; this records what somebody
       * asked for and who agreed to it. FIMCO can ask, CAPX approves, and the
       * issuer key executes — three parties, so no single one can both claim
       * shares exist and create tokens against them.
       */
      await sql`
        create table if not exists capx.issuance_requests (
          id           uuid primary key default gen_random_uuid(),
          security     text not null,
          kind         text not null,           -- mint | burn
          quantity     numeric(38,8) not null,
          note         text,
          requested_by text not null,
          status       text not null default 'pending',  -- pending | approved | executed | rejected
          decided_by   text,
          decided_at   timestamptz,
          tx_hash      text,
          executed_at  timestamptz,
          created_at   timestamptz not null default now()
        )`;

      /*
       * The last good price history per DSE security.
       *
       * The exchange's server goes down from time to time, and every chart
       * went blank with it. Each successful fetch is kept here and served when
       * the exchange cannot be reached, marked with when it was fetched.
       */
      await sql`
        create table if not exists capx.price_history_cache (
          symbol     text primary key,
          candles    jsonb not null,
          fetched_at timestamptz not null default now()
        )`;

      /*
       * The securities DSE last told us exist.
       *
       * Only one DSE endpoint enumerates the market, and it is the live
       * session feed — which answers "No data available.." outside a
       * session. The universe therefore collapsed to nothing every night,
       * every weekend and every holiday, and with it the whole price board:
       * not a stale board, an empty one. Each non-empty answer is kept here
       * so the quiet hours show yesterday's closes instead of nothing.
       */
      await sql`
        create table if not exists capx.dse_universe (
          symbol  text primary key,
          seen_at timestamptz not null default now()
        )`;

      /*
       * Every price the oracle has published, read back from its events.
       *
       * The chart's last line of defence when the exchange is down: CAPX's own
       * published prices are permanent on-chain, so a history can always be
       * drawn from them. `sync_cursors` records how far the reading has got.
       */
      await sql`
        create table if not exists capx.oracle_points (
          symbol     text not null,
          price      numeric(38,8) not null,
          at         timestamptz not null,
          block      bigint not null,
          source     text,
          primary key (symbol, at)
        )`;
      await sql`
        /*
         * Standing orders: buy this much of this share, this often.
         *
         * The schedule is a next-run timestamp rather than a cron expression,
         * because the question the worker asks is "what is due now" and a
         * timestamp answers it with an index instead of a parse. Advancing it
         * is the worker's own job, so a run that fails does not silently skip
         * a month.
         */
        create table if not exists capx.recurring_buys (
          id          uuid primary key default gen_random_uuid(),
          user_id     uuid not null references capx.users(id) on delete cascade,
          symbol      text not null,
          amount_tzs  numeric(38,2) not null,
          /* weekly | monthly */
          cadence     text not null,
          /* 0–6 for weekly, 1–28 for monthly. Capped at 28 so every month has one. */
          day_of      int not null,
          next_run    timestamptz not null,
          /* active | paused */
          status      text not null default 'active',
          last_run_at timestamptz,
          last_error  text,
          runs        int not null default 0,
          misses      int not null default 0,
          created_at  timestamptz not null default now()
        )`;

      await sql`
        /*
         * Where to push a notification for a customer.
         *
         * One row per browser, not per person: somebody with a phone and a
         * laptop has two, and a subscription belongs to the installation
         * rather than the account. The endpoint is the identity — the browser
         * reissues it when it expires, and the old one simply stops working,
         * which is why a 404 or 410 from the push service deletes the row.
         */
        create table if not exists capx.push_subscriptions (
          endpoint   text primary key,
          user_id    uuid not null references capx.users(id) on delete cascade,
          p256dh     text not null,
          auth       text not null,
          user_agent text,
          created_at timestamptz not null default now(),
          last_sent_at timestamptz,
          failures   int not null default 0
        )`;

      await sql`
        /*
         * The broker's account with CAPX.
         *
         * Every shilling trade charges a fee and part of it is the broker's —
         * they hold the shares and carry the regulated relationship with the
         * exchange. That share is not a number computed for a dashboard: it is
         * money owed, so it is an append-only ledger like the customers' one,
         * with earnings positive and payouts negative and a balance that is
         * their sum. Nothing is ever edited; a correction is another row.
         *
         * The shillings themselves sit in the omnibus until a payout is made,
         * exactly as the customers' do.
         */
        create table if not exists capx.broker_ledger (
          id         uuid primary key default gen_random_uuid(),
          party      text not null default 'fimco',
          /* fee | payout | adjustment */
          kind       text not null,
          amount_tzs numeric(38,2) not null,
          security   text,
          order_id   uuid,
          /* Unique per event, so a replayed trade cannot pay twice. */
          ref        text,
          note       text,
          created_by text,
          created_at timestamptz not null default now()
        )`;

      await sql`
        /*
         * When each scheduled job last ran, and what it did.
         *
         * A cron that is not firing looks exactly like a cron that is firing
         * and finding nothing to do — standing orders that never execute and
         * a portfolio summary that never arrives are the same silence. One
         * row per job, overwritten each run, so the desk can say "last ran at
         * 09:00, bought two" instead of leaving somebody to guess.
         */
        /*
         * What customers say to each other on a market page.
         *
         * Kept per security rather than globally: a conversation about CRDB
         * belongs beside CRDB's price, and a single firehose would be a
         * different product. Deletion is a timestamp, not a removal — a
         * comment somebody replied to cannot simply vanish, and a moderator
         * needs to see what was said.
         */
        create table if not exists capx.comments (
          id         uuid primary key default gen_random_uuid(),
          symbol     text not null,
          user_id    uuid not null references capx.users(id) on delete cascade,
          body       text not null,
          /* Handles named with @, stored so a mention survives a later
             username change and can be highlighted without re-parsing. */
          mentions   jsonb not null default '[]'::jsonb,
          /* What this is a reply to. One level: a thread of threads is a
             different product, and a flat list of replies under a comment is
             what a conversation about a share actually looks like. */
          parent_id  uuid references capx.comments(id) on delete cascade,
          deleted_at timestamptz,
          created_at timestamptz not null default now()
        )`;

      await sql`
        /*
         * An external wallet, bound to a verified CAPX account.
         *
         * This is where the KYC perimeter reaches self-custody. CAPX will only
         * ever send a tokenised share to an address that appears here against
         * an approved account, so "who did we sell to" has the same answer for
         * a MetaMask buyer as it does for a custodial one.
         *
         * The binding is proved by a signature over a nonce we issued, so an
         * address cannot be claimed by someone who does not hold its key.
         * One address belongs to one account: linking it elsewhere would make
         * the KYC record ambiguous at exactly the moment it matters.
         */
        create table if not exists capx.wallet_links (
          id          uuid primary key default gen_random_uuid(),
          user_id     uuid not null references capx.users(id) on delete cascade,
          address     text not null,
          /* The challenge most recently issued for this address. */
          nonce       text,
          nonce_at    timestamptz,
          verified_at timestamptz,
          revoked_at  timestamptz,
          created_at  timestamptz not null default now()
        )`;

      await sql`
        /*
         * A share sold to, or bought back from, somebody's own wallet.
         *
         * CAPX is the counterparty: there is no pool in these securities and
         * does not need to be. The price is the DSE close the oracle carries,
         * converted at the nTZS rate — the same two numbers the custodial
         * ticket uses, so a share cannot cost one thing in the app and another
         * on-chain.
         *
         * Money moves in two legs and they are deliberately not simultaneous:
         * the customer pays first, from the address they verified, and CAPX
         * sends only against a mined receipt it has read itself. The funding
         * hash is unique in this table, so a receipt replayed twice settles once.
         */
        create table if not exists capx.otc_orders (
          id           uuid primary key default gen_random_uuid(),
          reference    text not null,
          user_id      uuid not null references capx.users(id) on delete cascade,
          address      text not null,
          security     text not null,
          side         text not null,
          /* Shares, and the two numbers that priced them, kept so a fill can
             be explained months later without re-deriving anything. */
          qty          numeric not null,
          price_tzs    numeric not null,
          usd_per_tzs  numeric not null,
          gross_usdc   numeric not null,
          fee_usdc     numeric not null,
          /* What the customer actually pays, or is actually paid. */
          net_usdc     numeric not null,
          status       text not null default 'quoted',
          funding_tx   text,
          settle_tx    text,
          failure      text,
          expires_at   timestamptz not null,
          settled_at   timestamptz,
          created_at   timestamptz not null default now()
        )`;

      await sql`
        /*
         * A one-time ticket to set a new password.
         *
         * The token itself is never stored — only its SHA-256 — so a leaked
         * copy of this table cannot be used to take an account. It is spent
         * on first use and dies an hour after it was issued, whichever comes
         * first, and setting a password ends every other session on the
         * account: if somebody reset it because they were locked out by
         * another person, leaving that person signed in defeats the point.
         */
        create table if not exists capx.password_resets (
          id         uuid primary key default gen_random_uuid(),
          user_id    uuid not null references capx.users(id) on delete cascade,
          token_hash text not null,
          expires_at timestamptz not null,
          used_at    timestamptz,
          created_at timestamptz not null default now()
        )`;

      await sql`
        /*
         * The last corporate-action multiplier applied to each security.
         *
         * A US dividend or split does not rewrite token balances; it raises a
         * WAD multiplier on the contract, so one token comes to represent
         * slightly more than one share. A wallet holding the token gets that
         * automatically. A custodial claim does not: it is a fixed number in
         * the ledger, written at trade time, and nothing ever revisited it —
         * so the uplift accumulated on CAPX's side of the book instead of
         * reaching the people whose money bought it.
         *
         * This is the high-water mark per symbol. Anything above it is
         * undistributed, and a run credits the difference to whoever holds
         * the claim. Absent a row, the baseline is 1.0, which is where every
         * one of these tokens started — so the first run distributes
         * everything outstanding rather than quietly writing it off.
         */
        create table if not exists capx.corporate_actions (
          symbol       text primary key,
          multiplier   numeric(38,18) not null,
          /* What the last run did, for the desk to read back. */
          holders      integer not null default 0,
          qty_credited numeric(38,8) not null default 0,
          applied_at   timestamptz not null default now()
        )`;

      await sql`
        /*
         * Whoever stands ready to buy inventory so a customer can be paid.
         *
         * A redemption needs shillings, and the shillings arrive when
         * somebody buys the tokens the seller handed back. Usually that is
         * the next customer. When it is not, it is one of these: an account
         * that keeps a funded balance and has agreed, in advance, to be the
         * buyer.
         *
         * It is a row rather than an environment variable because there will
         * be more than one. FIMCO first, since they already custody the
         * underlying and a claim on CAPX against their own shares is
         * circular in their favour — but nothing here is specific to them.
         *
         * Every limit is nullable and every null means "no limit yet". The
         * shape is here so the terms can be written down the day they are
         * agreed, rather than the schema having to change then.
         */
        create table if not exists capx.liquidity_providers (
          id            uuid primary key default gen_random_uuid(),
          name          text not null,
          /* The CAPX account holding their shillings and their inventory.
             Their money sits in the omnibus like everybody else's, and this
             is what records that it is theirs. */
          user_id       uuid not null references capx.users(id) on delete cascade,
          /* Their own login for the desk, stored as a digest. */
          token_hash    text unique,
          /* The most inventory they will hold, valued at the mark. Null until
             a size is agreed. */
          committed_tzs numeric(38,2),
          /* The most they will be asked for in one day, so a bad week cannot
             drain them in an afternoon. */
          max_daily_tzs numeric(38,2),
          /* Stop buying before the balance reaches zero: a facility that
             fails gracefully is worth more than one that fails completely. */
          floor_tzs     numeric(38,2) not null default 0,
          /* Refuse to buy when the published mark is further than this from
             the exchange's own close. Buying blind is how an automatic bid
             becomes a blank cheque. */
          band_pct      numeric(6,2),
          /* Their switch, not ours. */
          active        boolean not null default true,
          created_at    timestamptz not null default now()
        )`;

      await sql`
        /*
         * Every pledge instruction sent to the CSD, and what became of it.
         *
         * The row is written before the instruction leaves, because the
         * exchange forbids retrying a hold or a release automatically after
         * a timeout and offers no lookup by our own reference. A row stuck
         * at 'sending' is therefore the correct thing to find: it says an
         * instruction may be in flight and the holdings are the only way to
         * settle it, rather than leaving no trace at all.
         *
         * was_pledged is the balance read immediately before, because the
         * confirmation is a comparison — a security can be pledged for more
         * than one reason, and an absolute threshold would read somebody
         * else's lock as ours.
         */
        create table if not exists capx.pledge_instructions (
          id               uuid primary key default gen_random_uuid(),
          security         text not null,
          /* hold | release */
          action           text not null,
          /* Whole shares: the CSD refuses a decimal. */
          quantity         numeric(38,0) not null,
          isin             text not null,
          investor_account text not null,
          broker_code      text not null,
          /* sending | accepted | confirmed | unconfirmed | failed */
          status           text not null default 'sending',
          /* Quoted to DSE support; their guide asks for it on every call. */
          request_id       text,
          /* The CSD's own answer, as distinct from the exchange's 2000. */
          upstream_accepted boolean,
          trade_date       text,
          settlement_date  text,
          was_pledged      numeric(38,6),
          reason           text,
          actor            text,
          created_at       timestamptz not null default now(),
          confirmed_at     timestamptz
        )`;

      /* The application throttle counts over these two, on every public
         submission. Small table today; the scan is the kind of thing that is
         cheap until the day it is not. */
      await sql`
        create index if not exists partners_applied_ip_idx
          on capx.partners (applied_ip, created_at)`;
      await sql`
        create index if not exists partners_contact_email_idx
          on capx.partners (lower(contact_email), created_at)`;

      await sql`
        create index if not exists pledge_instructions_open
          on capx.pledge_instructions (created_at)
         where status in ('sending', 'accepted', 'unconfirmed')`;

      await sql`
        /*
         * The chain leg of a trade the ledger has already settled.
         *
         * One row per settled order, including the ones that will never be
         * sent: a trade between two custodial parties moves no tokens
         * between custodians, so there is nothing to transact, and recording
         * that explicitly is the difference between an answer and a gap.
         *
         * order_id is unique, which is the whole idempotency story — a
         * settlement is a transfer of real tokens and a second one for the
         * same trade would be a loss, so the database refuses it rather than
         * any code having to remember to.
         */
        create table if not exists capx.settlements (
          order_id       uuid primary key references capx.orders(id) on delete cascade,
          symbol         text not null,
          qty            numeric(38,18) not null,
          /* internal — same custody both sides; external — tokens must move. */
          kind           text not null,
          /* internal | pending | sent | confirmed | failed | blocked */
          status         text not null,
          buyer_address  text,
          seller_address text,
          tx_hash        text,
          attempts       integer not null default 0,
          /* When a failed send may be tried again. Null means now. */
          next_attempt_at timestamptz,
          reason         text,
          created_at     timestamptz not null default now(),
          sent_at        timestamptz,
          confirmed_at   timestamptz
        )`;

      await sql`
        create index if not exists settlements_due on capx.settlements (next_attempt_at)
         where status = 'pending'`;

      await sql`
        /*
         * A payout waiting for the shillings to arrive.
         *
         * Refusing a withdrawal is honest and unpleasant: the customer did
         * nothing wrong, their balance is real, and being told to come back
         * later reads as a broken promise. Queueing says the same thing
         * without the refusal — it is accepted, it is waiting, and it will be
         * sent.
         *
         * Only reached when the float is short and no provider could cover
         * it, which with a funded standing bid should be rare. The row is the
         * record that somebody is owed money and that CAPX knows it.
         */
        create table if not exists capx.withdrawal_queue (
          id           uuid primary key default gen_random_uuid(),
          user_id      uuid not null references capx.users(id) on delete cascade,
          amount_tzs   numeric(38,2) not null,
          /* Where it is going, as the withdrawal route understood it. */
          destination  jsonb not null default '{}'::jsonb,
          /* queued | sent | cancelled | failed */
          status       text not null default 'queued',
          attempts     integer not null default 0,
          last_error   text,
          created_at   timestamptz not null default now(),
          sent_at      timestamptz
        )`;

      await sql`
        /*
         * What a provider was asked for and what they bought.
         *
         * The daily limit is enforced from this rather than from a counter on
         * the provider row, because a counter has to be reset by something
         * and a sum does not.
         */
        create table if not exists capx.lp_fills (
          id          uuid primary key default gen_random_uuid(),
          provider_id uuid not null references capx.liquidity_providers(id) on delete cascade,
          symbol      text not null,
          qty         numeric(38,8) not null,
          tzs         numeric(38,2) not null,
          order_id    uuid,
          created_at  timestamptz not null default now()
        )`;

      await sql`
        create table if not exists capx.job_runs (
          job        text primary key,
          ran_at     timestamptz not null default now(),
          ok         boolean not null default true,
          detail     jsonb not null default '{}'::jsonb
        )`;

      /*
       * Who looked at what, on the oversight portal.
       *
       * DSE reads the Dar es Salaam book in full, identity documents
       * included, and a party that can read a customer's NIDA and their
       * selfie should leave a record when they do. Not as a deterrent — the
       * access is agreed and legitimate — but because the customer whose
       * document it is may one day ask who has seen it, and "we do not keep
       * that" is not an answer anybody should have to give.
       *
       * Written for every read of a named customer and every identity image,
       * not for the aggregate pages, since recording that somebody opened a
       * list of totals tells nobody anything and would bury the rows that
       * matter. Append-only by use: nothing updates or deletes these.
       */
      await sql`
        create table if not exists capx.access_log (
          id         bigserial primary key,
          actor      text not null,          -- DSE | CAPX | FIMCO
          action     text not null,          -- customer.view | kyc.document | …
          subject    text,                   -- user id, security, document id
          detail     jsonb not null default '{}'::jsonb,
          ip         text,
          created_at timestamptz not null default now()
        )`;
      await sql`
        create index if not exists access_log_at
          on capx.access_log (created_at desc)`;
      await sql`
        create index if not exists access_log_subject
          on capx.access_log (subject, created_at desc)`;

      /*
       * One row a day, holding the number that fixes that day's DSE trades.
       *
       * The leaves are deliberately not stored. Keeping them would make the
       * portal's verification cheaper and worthless: the check that matters
       * is re-deriving the root from the live rows and seeing whether it
       * still equals what went onchain, and a check run against a stored
       * copy of the inputs would pass whatever happened to the originals.
       *
       * `day` is unique because two roots for one day would turn the thing
       * this exists to settle into an argument about which transaction
       * counts. A day is posted once; a failed attempt may be retried, and
       * stops being retriable the moment one succeeds.
       */
      await sql`
        create table if not exists capx.dse_anchors (
          day       date primary key,
          root      text not null,            -- 64 hex, all zeroes if nothing traded
          trades    integer not null default 0,
          tx_hash   text,
          status    text not null default 'pending',   -- pending | posted | failed
          error     text,
          posted_at timestamptz,
          created_at timestamptz not null default now()
        )`;
      /* The anchor and the portal both ask "what settled on this day", and
         both ask it once per day shown. */
      await sql`
        create index if not exists orders_settled_at
          on capx.orders (settled_at) where status = 'settled'`;

      await sql`
        create table if not exists capx.ops_contacts (
          /* Which party these addresses belong to: "fimco" today. */
          party      text primary key,
          /* Addresses, in the order they were entered. */
          emails     jsonb not null default '[]'::jsonb,
          updated_at timestamptz not null default now(),
          updated_by text
        )`;

      await sql`
        create table if not exists capx.sync_cursors (
          name  text primary key,
          block bigint not null,
          updated_at timestamptz not null default now()
        )`;

      // Reference prices, each with where it came from and when. A price with
      // no provenance is a number somebody typed, and settlement decides what a
      // share is worth (Rule 7).
      await sql`
        create table if not exists capx.oracle_prices (
          symbol      text primary key,
          price_tzs   numeric(38,8) not null,
          source      text not null,
          updated_at  timestamptz not null default now()
        )`;

      /*
       * Identity checks.
       *
       * The images live in the database rather than object storage because
       * there is no bucket configured and adding one would mean another
       * credential to lose; at this volume a few megabytes of bytea is the
       * smaller risk. They are never served without the admin token, and the
       * column they sit in is the reason the review route reads them one at a
       * time rather than selecting the whole row.
       *
       * A submission is kept after review rather than deleted, because the
       * evidence for a decision has to outlive the decision. That also means
       * this table holds identity documents: it is the one place in the schema
       * where a retention policy is a real obligation rather than tidiness.
       */
      await sql`
        create table if not exists capx.kyc_submissions (
          id            uuid primary key default gen_random_uuid(),
          user_id       uuid not null references capx.users(id) on delete cascade,
          doc_type      text not null,
          doc_number    text,
          doc_image     bytea not null,
          doc_mime      text not null,
          selfie_image  bytea not null,
          selfie_mime   text not null,
          status        text not null default 'pending',
          reason        text,
          reviewed_by   text,
          reviewed_at   timestamptz,
          created_at    timestamptz not null default now()
        )`;

      /*
       * Fees moved out of the omnibus.
       *
       * Fees are charged inside a trade and stay where the trade left them, so
       * without a record of what has been taken out, "how much is still owed to
       * the business" is the difference between two things that are never
       * written down together. A sweep is recorded before the transfer is
       * attempted and marked after, so a crash mid-flight leaves a row to
       * reconcile rather than money moved with nothing to show for it.
       */
      await sql`
        create table if not exists capx.fee_sweeps (
          id           bigserial primary key,
          amount_tzs   numeric(38,2) not null,
          destination  text not null,
          status       text not null default 'pending',
          transfer_id  text,
          tx_hash      text,
          error        text,
          created_at   timestamptz not null default now(),
          settled_at   timestamptz
        )`;

      /*
       * US shares that arrived as a B20 transfer to the treasury.
       *
       * Apart from capx.deposits because that table is cash-shaped through
       * and through — amount_tzs is not null, usdc_credited is a dollar
       * figure — and a share count squeezed into either would be read as
       * money by every report that sums them.
       *
       * One transaction credits one customer, ever: the unique index on the
       * hash is the replay guard, exactly as funding_tx is for cash.
       */
      await sql`
        create table if not exists capx.share_deposits (
          id           uuid primary key default gen_random_uuid(),
          user_id      uuid not null references capx.users(id) on delete cascade,
          security     text not null,
          qty          numeric(38,18) not null,
          tx_hash      text not null,
          from_address text not null,
          block        bigint not null,
          partner_id   uuid,
          status       text not null default 'pending',
          created_at   timestamptz not null default now(),
          settled_at   timestamptz
        )`;

      /*
       * Columns added after a table first shipped.
       *
       * `create table if not exists` is a no-op on an existing table, so a new
       * column in the definition above never reaches a database that already
       * has the table. Every late addition has to be listed here as well —
       * missing one surfaces as a runtime "column does not exist" on the write
       * path, which is the worst place to find it.
       *
       * These run before any index is created, because an index over a
       * late-added column cannot exist before the column does — getting that
       * order wrong aborts the whole migration and leaves the column missing.
       */
      const lateColumns: Record<string, string[]> = {
        pledge_instructions: [
          /*
           * The CSD's own result code and words.
           *
           * Their guide documents `upstream.accepted`, a boolean, and UAT
           * sends no such field. What it sends is a code and a sentence —
           * `6001`, "Pledge balance upstream rejected (502)" — inside an
           * envelope the exchange has already marked 2000, "accepted".
           * Without these two the row records a refusal as "the CSD did not
           * say", and a desk told that waits for a lock that was refused
           * while the request was still open.
           */
          "upstream_code text",
          "upstream_message text",
          /*
           * The CSD's own references, out of its reply nested inside the
           * exchange's. The exchange's request_id identifies our call to
           * the exchange; these identify the instruction queued behind it,
           * and are what DSE support can actually look up. Without them a
           * pledge that sits on their settlement queue for a day is a thing
           * we can describe but not name.
           */
          "csd_transaction_id text",
          "csd_processing_id text",
          /* SENT when queued. Not a lock: see confirm(). */
          "csd_status text",
          /*
           * The other two balances as they stood before the instruction.
           *
           * was_pledged alone assumed a pledge shows up as a flag inside the
           * investor's account. The first applied pledge did not behave that
           * way: on 5 Dec 2026 a hold for 2 VODA left pledgedBalance at 0 and
           * took totalBalance from 18 to 16. Whatever the right reading, a
           * single before-figure cannot tell "it locked, somewhere we are not
           * looking" apart from "nothing happened", and that distinction is
           * what stands between a token and an unbacked one.
           */
          "was_total numeric(38,6)",
          "was_free numeric(38,6)",
        ],
        orders: [
          /*
           * What a shilling buy converted, written the moment it converted.
           *
           * A TZS buy swaps shillings for USDC and then trades. The swap is
           * irreversible, so if the trade fails the customer's money is now
           * USDC and the ledger has to say so. That unwind lived only in the
           * memory of the request that was already failing — a database
           * error, a timeout or a deploy between the swap and the unwind and
           * the shillings were gone from the omnibus with the ledger still
           * claiming them, which is an unbacked liability and nothing left
           * to reconstruct it from.
           *
           * Recorded here it survives the request, so a later pass can
           * finish what the request could not.
           */
          "swap_tzs numeric(38,2)",
          "swap_usdc numeric(38,6)",
        ],
        users: [
          /* Which partner introduced this customer, if any. Null is a customer
             who came to CAPX directly, which is most of them. */
          "partner_id uuid references capx.partners(id)",
          /* The partner's own id for them, so reconciliation needs no mapping
             table on either side. */
          "partner_ref text",
          /*
           * Whether this account's trading is public.
           *
           * Off until somebody turns it on. A customer's positions and
           * returns are among the most sensitive things here, and nobody who
           * signed up before there was a leaderboard agreed to appear on one.
           */
          "share_activity boolean not null default false",
          /* When the account holder agreed to the terms. Null for accounts
             opened before there were any, which is a fact worth keeping rather
             than back-filling with a date nobody chose. */
          "terms_accepted_at timestamptz",
          /*
           * When this person accepted the sandbox disclosure.
           *
           * Separate from terms_accepted_at on purpose. The terms are the
           * contract; this is an acknowledgement that CAPX and nTZS are both
           * operating under regulatory sandbox authorisations with the limits
           * that implies. They can change independently, and a regulator
           * asking when somebody was told is asking about this column.
           */
          "sandbox_accepted_at timestamptz",
          /*
           * Who verified this person, and on whose word.
           *
           * "capx" means a human here read the documents. "partner" means a
           * partner CAPX has granted reliance attested to it. The difference
           * matters to a regulator asking how an account came to be able to
           * trade, and it cannot be reconstructed after the fact — so it is
           * written at the moment of approval.
           */
          "kyc_source text",
          "kyc_attested_by text",
          "kyc_attested_at timestamptz",
          /* Which document the number in `nida_number` belongs to. The column
             is named for the one Tanzanians mostly carry, but a passport or a
             licence is just as valid and storing one under a NIDA label made
             the record say something untrue. */
          "doc_type text",
          "nida_number text",
          "is_admin boolean not null default false",
          "username text",
          // Small, resized data URL rather than a blob store: an avatar is a
          // few kilobytes and adding object storage for it would be a whole
          // dependency for one field.
          "avatar text",
        ],
        deposits: [
          /*
           * The on-chain transfer that funded this, when a partner paid in
           * stablecoin rather than through a collection. Uniquely indexed, so
           * the same transaction can never be credited twice however many
           * times it is submitted.
           */
          "funding_tx text",
          /*
           * An order to place the moment this deposit is credited.
           *
           * A partner can hand over the transfer and the trade in one call.
           * It is held rather than executed because the money is not CAPX's
           * to trade against until its block is safe — buying first and
           * hoping the transfer sticks is the one thing the finality gate
           * exists to prevent.
           *
           * Keyed to the deposit, so it executes once however many times the
           * settlement sweep passes over the row.
           */
          /*
           * Set when a deposit was credited before its block was safe, and
           * cleared the moment it goes safe. Non-null therefore means "this
           * credit is still reversible and still counts against the early
           * exposure ceiling" — the sweep scans on it, so it is the whole
           * record that an unwind may still be owed.
           */
          "early_credit_at timestamptz",
          "on_arrival jsonb",
          "on_arrival_status text",
          "on_arrival_order_id uuid",
          "on_arrival_error text",
          /* Which partner introduced the deposit, so the desk can tell a
             partner's funding from a customer's own without a join. */
          "partner_id uuid references capx.partners(id)",
          "ntzs_status text", "ntzs_reference text", "swap_ref text", "transfer_tx text",
          "rate_tzs_usdc numeric(38,8)", "metadata jsonb not null default '{}'::jsonb",
        ],
        fee_sweeps: [
          /* Which side of the split this leg moved: capx | fimco. Older rows
             predate the split and are all CAPX's, which the default says. */
          "party text not null default 'capx'",
        ],
        ops_contacts: [
          /*
           * Where a counterparty's money is paid. Theirs to set, because the
           * account a payment lands in is not something we should be typing
           * on their behalf — and CAPX decides when it moves, not where.
           */
          "payout jsonb",
        ],
        custody_attestations: [
          /* Who filed it, as distinct from who it names as custodian. */
          "filed_by text",
          /* The evidence itself — a pledge of shares or a holding statement —
             as a data URL, the way KYC documents are kept. A reference number
             says a document exists; this is the document. Never selected by
             the listing queries: it is hundreds of kilobytes and is served on
             its own route. */
          "document text", "document_name text",
        ],
        sessions: [
          /* Added once a wallet could open one. */
          "via text not null default 'password'",
        ],
        comments: [
          /* Replies arrived after the table did. */
          "parent_id uuid references capx.comments(id) on delete cascade",
        ],
        notifications: [
          /* Which holding a trade notification concerns, so the row can show
             the company rather than a generic arrow. Null on deposits and
             withdrawals, which are about money rather than a share. */
          "asset text",
          /* Where tapping the row should go. It was only ever passed to the
             push payload, so the same event opened the right page from a
             phone's lock screen and nothing at all from inside the app. */
          "url text",
          /* Who did it, where a person did. A mention wearing the sender's
             face is recognisable before the sentence is read. */
          "actor text",
        ],
        withdrawal_queue: [
          /*
           * What has already gone out against this row.
           *
           * A short float is now shared out rather than spent on whoever
           * asked first, so a row can be part paid and stay queued for the
           * rest. Without this the retry would send the full amount again.
           */
          "paid_tzs numeric(38,2) not null default 0",
        ],
        partners: [
          /*
           * Where an application came from.
           *
           * The register endpoint is public and unauthenticated by design —
           * somebody without a key has to be able to ask for one. The cost
           * is that anybody can file one, and until these columns existed
           * there was no way to tell a colleague's test harness from a
           * stranger: two December applications with generated addresses
           * could not be attributed either way.
           *
           * CAPX's desk only. A partner never sees another's, and nobody
           * sees their own — it is an abuse signal, not account detail.
           */
          "applied_ip text",
          "applied_user_agent text",
          /*
           * Whether CAPX accepts this partner's own verification.
           *
           * Reliance on third-party KYC: the partner has identified their
           * customer and attests to it, and CAPX takes that rather than
           * reviewing documents again. A real and ordinary arrangement, and
           * one that only works when it is granted deliberately — off by
           * default, because a self-service flag would let anybody who filled
           * in the registration form mint verified customers who trade.
           *
           * CAPX remains responsible either way, which is why every
           * attestation is recorded with the partner's name on it and can be
           * overridden from the desk.
           */
          "kyc_reliance boolean not null default false",
        ],
        lp_fills: [
          /*
           * Which way the fill went.
           *
           * The table was written when a provider could only buy. Now they
           * release inventory too, and the two must be told apart: the daily
           * limit counts what they were asked to absorb, not what they sold
           * back, and cost basis is buys net of sells rather than the sum of
           * both. Defaulting to 'buy' is correct for every row that predates
           * selling.
           */
          "side text not null default 'buy'",
        ],
        securities: [
          /*
           * The ISIN, because the CSD will not take a ticker.
           *
           * Everything in CAPX keys a security by its DSE code — CRDB, NMB —
           * and the pledge API identifies one by `securityIsin`, an ISIN like
           * TZ0000000001, with a `securityDesc` beside it. Neither is
           * derivable from the other, so the mapping has to be stored, and a
           * security without one simply cannot be pledged.
           */
          "isin text",
        ],
        liquidity_providers: [
          /*
           * The mark a provider will not sell below, as a percentage above
           * what they paid. Null means no floor agreed, so the standing offer
           * releases at whatever the published mark is.
           */
          "min_margin_pct numeric(6,2)",
          /*
           * What the provider earns, in basis points off the mark on
           * acquisition. Null is not "no spread" — it is the standard rate,
           * because a provider with no agreed spread is working for nothing
           * and that is never what was meant.
           */
          "spread_bps numeric(6,2)",
          /*
           * Whether this provider is also the custodian broker.
           *
           * FIMCO is both. Their broker share of the fee is already
           * compensation for the relationship, so paying them a spread on top
           * would take their side of a single customer exit to 2% and leave
           * CAPX with 0.5%. Set here rather than inferred, because the broker
           * is identified by a fee destination and a provider by a ledger
           * account, and guessing that two are the same party is exactly the
           * kind of inference that is right until it quietly is not.
           */
          "also_broker boolean not null default false",
          /*
           * Where this maker settles on chain.
           *
           * A ledger account is enough to hold a claim and not enough to be a
           * counterparty: SettlementEngine.settle() moves a token and cash
           * between two addresses, and InvestorRegistry gates both. So a
           * maker without one can take a position in the ledger and cannot be
           * the party on the other side of a settled trade.
           *
           * Nullable, and nullable on purpose. A provider funded today
           * settles against the treasury like every trade does now; the
           * address is what moves them onto the engine, and making it
           * required would have meant no provider could exist until the
           * custody question with their bank was answered. Stored lowercase,
           * because an address compared case-sensitively against a
           * checksummed copy of itself is a bug that only appears for some
           * addresses.
           */
          "wallet_address text",
        ],
      };
      for (const [table, columns] of Object.entries(lateColumns)) {
        for (const col of columns) {
          await sql.unsafe(`alter table capx.${table} add column if not exists ${col}`);
        }
      }

      /*
       * Fill in the published ISINs for securities that have none.
       *
       * Only where it is null, so a value set on the desk is never
       * overwritten — this is a default that saves somebody transcribing
       * twelve characters into the field that decides which shares get
       * pledged, not a claim to be authoritative about them.
       *
       * After the column loop, not before: the isin column is added there,
       * and running this first meant every statement failed on a fresh
       * database and was swallowed by the catch — so the seed would only
       * have landed on the second migration, which is the kind of bug that
       * never shows up where it was written.
       */
      {
        const { DSE_ISINS } = await import("./dseIsins");
        for (const [symbol, isin] of Object.entries(DSE_ISINS)) {
          await sql`update capx.securities set isin = ${isin}
                     where symbol = ${symbol} and isin is null`.catch(() => {});
        }
      }


      /*
       * Mentions that predate the columns above.
       *
       * They were written as generic alerts with nowhere to go and nobody
       * attached, so in the bell they are a hazard triangle that does not
       * open. The handle is recoverable from the title CAPX wrote and the
       * destination from the security, so they are repaired rather than left
       * as a pocket of rows that behave differently from every later one.
       *
       * Idempotent by the `actor is null` guard: once repaired, no row
       * matches again.
       */
      await sql`
        update capx.notifications
           set kind  = 'mention',
               actor = substring(title from '^@([A-Za-z0-9._-]+) '),
               url   = case when asset is not null
                            then '/markets/' || lower(asset) || '#comments'
                            else url end
         where kind = 'alert'
           and actor is null
           and title like '@%% mentioned you'
           and substring(title from '^@([A-Za-z0-9._-]+) ') is not null`;

      // Indexes last: every column they reference exists by now.
      await sql`create index if not exists sessions_user_idx on capx.sessions(user_id)`;
      await sql`create unique index if not exists users_username_idx
                  on capx.users (lower(username)) where username is not null`;
      await sql`create index if not exists ledger_user_asset_idx on capx.ledger_entries(user_id, asset)`;
      await sql`create unique index if not exists ledger_ref_idx on capx.ledger_entries(ref) where ref is not null`;
      await sql`create index if not exists notif_user_idx on capx.notifications(user_id, id desc)`;
      await sql`create unique index if not exists notif_ref_idx on capx.notifications(ref) where ref is not null`;
      await sql`create unique index if not exists broker_ledger_ref_idx
                  on capx.broker_ledger(ref) where ref is not null`;
      await sql`create index if not exists broker_ledger_party_idx
                  on capx.broker_ledger(party, created_at desc)`;
      await sql`create index if not exists push_user_idx on capx.push_subscriptions(user_id)`;
      await sql`create index if not exists recurring_due_idx
                  on capx.recurring_buys(next_run) where status = 'active'`;
      await sql`create index if not exists recurring_user_idx on capx.recurring_buys(user_id, created_at desc)`;
      await sql`create index if not exists custody_sec_idx on capx.custody_attestations(security, created_at desc)`;
      await sql`create index if not exists issuance_sec_idx on capx.issuance_events(security, created_at desc)`;
      await sql`create index if not exists fee_sweeps_status_idx on capx.fee_sweeps(status, created_at desc)`;
      await sql`create index if not exists kyc_user_idx on capx.kyc_submissions(user_id, created_at desc)`;
      await sql`create index if not exists kyc_status_idx on capx.kyc_submissions(status, created_at desc)`;
      await sql`create index if not exists orders_user_idx on capx.orders(user_id, created_at desc)`;
      await sql`create index if not exists deposits_user_idx on capx.deposits(user_id, created_at desc)`;
      await sql`create index if not exists comments_symbol_idx
                  on capx.comments(symbol, created_at desc)`;
      await sql`create index if not exists comments_user_idx on capx.comments(user_id)`;
      await sql`create index if not exists comments_parent_idx
                  on capx.comments(parent_id, created_at) where parent_id is not null`;
      await sql`create index if not exists lp_fills_provider_idx
                  on capx.lp_fills(provider_id, created_at desc)`;
      await sql`create index if not exists journal_trade_idx on capx.journal_legs(trade_id)`;
      await sql`create unique index if not exists partners_slug_idx on capx.partners(lower(slug))`;
      await sql`create unique index if not exists partner_keys_hash_idx on capx.partner_keys(key_hash)`;
      await sql`create index if not exists partner_keys_owner_idx on capx.partner_keys(partner_id)`;
      /* One partner, one idempotency key, one answer — forever. */
      await sql`create unique index if not exists partner_requests_idem_idx
                  on capx.partner_requests(partner_id, idempotency_key)`;
      await sql`create index if not exists partner_events_open_idx
                  on capx.partner_events(partner_id, delivered, created_at)`;
      await sql`create index if not exists users_partner_idx on capx.users(partner_id)`;
      /* One live link per partner per customer, and per partner per reference. */
      await sql`create unique index if not exists partner_links_pair_idx
                  on capx.partner_links(partner_id, user_id) where status <> 'revoked'`;
      await sql`create unique index if not exists partner_links_ref_idx
                  on capx.partner_links(partner_id, reference) where status <> 'revoked'`;
      await sql`create index if not exists partner_links_user_idx
                  on capx.partner_links(user_id) where status = 'active'`;
      /* One transaction funds one deposit, ever. */
      await sql`create unique index if not exists deposits_funding_tx_idx
                  on capx.deposits (lower(funding_tx)) where funding_tx is not null`;
      await sql`create index if not exists deposits_partner_idx
                  on capx.deposits(partner_id) where partner_id is not null`;
      /* A partner's own reference is unique within that partner, not globally. */
      await sql`create unique index if not exists users_partner_ref_idx
                  on capx.users(partner_id, partner_ref) where partner_ref is not null`;
      await sql`create unique index if not exists journal_ref_idx
                  on capx.journal_legs(ref) where ref is not null`;
      await sql`create index if not exists withdrawal_queue_open_idx
                  on capx.withdrawal_queue(status, created_at) where status = 'queued'`;
      await sql`create unique index if not exists wallet_links_address_idx
                  on capx.wallet_links (lower(address)) where revoked_at is null`;
      await sql`create index if not exists wallet_links_user_idx on capx.wallet_links(user_id)`;
      await sql`create unique index if not exists otc_reference_idx on capx.otc_orders(reference)`;
      /* The replay guard: one funding receipt settles one order, ever. */
      await sql`create unique index if not exists otc_funding_idx
                  on capx.otc_orders (lower(funding_tx)) where funding_tx is not null`;
      await sql`create index if not exists otc_user_idx on capx.otc_orders(user_id, created_at desc)`;
      /* Read on every quote to work out what inventory is already spoken for. */
      await sql`create index if not exists otc_open_idx
                  on capx.otc_orders(security, status) where status in ('quoted', 'funded')`;
      await sql`create unique index if not exists password_resets_token_idx
                  on capx.password_resets(token_hash)`;
      await sql`create index if not exists password_resets_user_idx
                  on capx.password_resets(user_id, created_at desc)`;
      await sql`create index if not exists deposits_status_idx on capx.deposits(status)`;
      await sql`create unique index if not exists share_deposits_tx_idx
                  on capx.share_deposits (lower(tx_hash))`;
      await sql`create index if not exists share_deposits_pending_idx
                  on capx.share_deposits (status) where status = 'pending'`;
      /* The duplicate check reads this on every settlement pass. */
      await sql`create index if not exists deposits_ntzs_ref_idx
                  on capx.deposits(ntzs_reference) where ntzs_reference is not null`;
    })().catch((e) => {
      migrated = null;
      throw e;
    });
  }
  return migrated;
}
