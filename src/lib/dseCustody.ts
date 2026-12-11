import "server-only";

/**
 * The DSE's CSD stakeholder API: reading custody and pledging shares.
 *
 * Custody has until now been a number a person typed. `custody.ts` reads an
 * approved attestation from `capx.custody_attestations`, compares it against
 * the on-chain registry and uses the smaller of the two — a good defence
 * against one of them being wrong, and no defence at all against both being
 * stale. This is the live source that replaces it: the CSD's own record of
 * what is held and what is locked.
 *
 * ## The rule this file exists to enforce
 *
 * A `2000` from a pledge instruction is not a lock.
 *
 * The exchange were explicit about it: 2000 means the CSD has received the
 * instruction and queued it, and the validation that matters — sufficient
 * quantity, account validity, pledgee details — happens later, during
 * processing. How a processing rejection is communicated is still to be
 * confirmed.
 *
 * So minting against a 2000 would issue tokens against shares that were never
 * pledged, and every solvency check downstream would pass, because our own
 * records would say the lock succeeded. That is the worst shape a custody bug
 * can take: silent, and self-confirming. `confirmPledge` below is the only
 * thing in this file that may be read as evidence of a lock, and it reads the
 * CSD's `pledgedBalance` rather than anything the instruction returned.
 *
 * ## What is deliberately absent
 *
 * Releasing a pledge. The exchange's answers covered the pledge path and said
 * nothing about the reverse, and release is the half that matters for
 * redemptions — burn the token, release the lock, sell on the exchange. It is
 * left out rather than guessed at: an invented endpoint that silently does
 * nothing is worse than an absent one, which at least refuses.
 */

/**
 * Four credentials, not two.
 *
 * The exchange's environment carries `applicationId` and `accessSecret`
 * alongside `stakeholderUsername` and `stakeholderPassword` — an application
 * identity and a user identity, which is a different shape from the client
 * id and secret this file first assumed. The names below are theirs, so that
 * whoever fills them in is matching labels rather than translating.
 *
 * How the four are presented on the token request — which ride in the body,
 * which in headers, and at what path — is not something to infer from the
 * variable names a second time. `tokenRequest` below is the one piece still
 * waiting on their collection, and it says so rather than guessing.
 */
/**
 * Read with the whitespace and quotes a pasted secret arrives wearing.
 *
 * treasury.ts strips both from the private key, and for the same reason:
 * values are copied out of an email or a dashboard and pick up a trailing
 * newline or a wrapping pair of quotes on the way. A key with a stray
 * newline is not a key.
 *
 * It matters more here than it looks. The application id and secret are
 * base64-encoded into an Authorization header, so a trailing newline does
 * not produce a visibly wrong value — it produces a header the gateway
 * cannot parse, rejected before anything looks at who is asking. Which is
 * what a 4000 "Invalid request" from a gateway looks like, and why the one
 * attempt that puts these in the body instead got further.
 */
const env = (name: string) =>
  (process.env[name] ?? "").trim().replace(/^["']|["']$/g, "").trim();

const BASE_URL = env("DSE_CSD_BASE_URL").replace(/\/+$/, "");
const APPLICATION_ID = env("DSE_CSD_APPLICATION_ID");
const ACCESS_SECRET = env("DSE_CSD_ACCESS_SECRET");
const STAKEHOLDER_USERNAME = env("DSE_CSD_STAKEHOLDER_USERNAME");
const STAKEHOLDER_PASSWORD = env("DSE_CSD_STAKEHOLDER_PASSWORD");

/** Our own BPID: the party receiving a pledge. */
export const DSE_BPID = env("DSE_CSD_BPID");

export const dseCustodyConfigured =
  BASE_URL.length > 0 && APPLICATION_ID.length > 0 && ACCESS_SECRET.length > 0
  && STAKEHOLDER_USERNAME.length > 0 && STAKEHOLDER_PASSWORD.length > 0;

/**
 * Which CSD settings this deployment actually has, by name.
 *
 * Names and booleans only — never a value, and never a length, since the
 * length of a 3-character application id narrows it usefully.
 *
 * Exists because "it works on my machine" was indistinguishable from "the
 * exchange is down" for two days. The same credentials that returned a
 * token from a laptop produced `4000 Invalid request` in production, and
 * nothing in the running deployment could say which variable was wrong or
 * whether one was missing at all. `vercel env pull` is no help: it returns
 * encrypted values as empty strings, so a local diff reports every variable
 * as blank whether it is set correctly or not.
 */
export const csdSettings = (): Record<string, boolean> => ({
  DSE_CSD_BASE_URL: BASE_URL.length > 0,
  DSE_CSD_APPLICATION_ID: APPLICATION_ID.length > 0,
  DSE_CSD_ACCESS_SECRET: ACCESS_SECRET.length > 0,
  DSE_CSD_STAKEHOLDER_USERNAME: STAKEHOLDER_USERNAME.length > 0,
  DSE_CSD_STAKEHOLDER_PASSWORD: STAKEHOLDER_PASSWORD.length > 0,
  DSE_CSD_BPID: DSE_BPID.length > 0,
});

/** The host we are pointed at. Not a secret, and the likeliest thing to be
    wrong: UAT and production differ by one label. */
export const csdHost = (): string | null => {
  try { return BASE_URL ? new URL(BASE_URL).host : null; } catch { return null; }
};

export class DseCustodyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    /**
     * What a caller may do about it.
     *
     * "verify" never means retry. It means the instruction may or may not
     * have been taken, and the only way to find out is to read the holdings —
     * which is the whole of the idempotency story here, since the CSD offers
     * no key and no lookup by our own reference.
     */
    readonly retry: "no" | "backoff" | "verify" = "no",
  ) {
    super(message);
    this.name = "DseCustodyError";
  }
}

/* ------------------------------------------------------------ accounts -- */

/**
 * The investor CDS account, for the holdings enquiry.
 *
 * Branded so it cannot be swapped with any other identifier at that call.
 * There is deliberately no matching type for the pledge instruction's
 * accounts: the exchange's guide and their email disagree about which of its
 * two account fields means what, and a type asserting one of them would
 * quietly make that choice permanent. Those stay named by meaning at the
 * call site until DSE settles it — see the note on PledgeRequest.
 */
export type CdsAccount = string & { readonly __brand: "CdsAccount" };

/* Loose on format and strict on the one thing that distinguishes it: the
   CDS numbering is not documented to us, so refusing everything that does
   not match a guessed pattern would reject valid accounts, while refusing
   the one shape known to belong elsewhere catches a swap. */
export function cdsAccount(raw: string): CdsAccount {
  const v = raw.trim().toUpperCase();
  if (!v) throw new DseCustodyError("bad_account", "A CDS account is required.", 400);
  if (/^B\d{1,6}\/[A-Z]$/.test(v)) {
    throw new DseCustodyError(
      "bad_account",
      `"${raw}" is a broker safe-custody account, not an investor CDS account. ` +
      `These two are swapped relative to the API's field names — check the mapping.`,
      400,
    );
  }
  return v as CdsAccount;
}

/* --------------------------------------------------------------- auth -- */

/**
 * The token, cached until shortly before it expires.
 *
 * UAT issues one good for about five and a half days and returns a
 * `refresh_token` with it. The lifetime is read from `expires_in` every time
 * rather than assumed: production will differ, and a hardcoded 471,599 would
 * be a self-inflicted outage the first time it does.
 */
type Token = { value: string; refresh: string | null; expiresAt: number };
let token: Token | null = null;
let inFlight: Promise<Token> | null = null;

/**
 * How long a failed token request is remembered before trying again.
 *
 * Nothing caches on failure, so every read of the desk re-authenticated —
 * and with four shapes attempted, one page load became four credential
 * submissions against a partner's UAT. That is indistinguishable from
 * someone trying passwords, and the likely result is a lockout earned by our
 * own retry loop rather than by anything wrong with the credentials.
 *
 * A minute is short enough that a reload picks up a fix on their side
 * quickly, and long enough that a desk left open does not hammer them.
 */
const FAILURE_COOLDOWN_MS = 60_000;
let lastFailure: { at: number; error: DseCustodyError } | null = null;

/** Renew this far before expiry, so a long request cannot straddle it. */
const RENEW_MARGIN_MS = 10 * 60_000;

/**
 * The token endpoint, which is not under /stakeholder at all.
 *
 * OAuth 2.0 password grant: the application identity goes in an HTTP Basic
 * header and the stakeholder user's credentials go in the body. This was
 * inferred twice before the exchange's guide arrived and was wrong both
 * times — first as a client id and secret pair, then as all four in the
 * body — which is why it is now transcribed from their document rather than
 * reasoned about.
 */
const TOKEN_PATH = process.env.DSE_CSD_TOKEN_PATH
  ?? "/iam/api/v1/stakeholders/oauth/token";

/**
 * Finds the access token in a response whose field names we do not know.
 *
 * The exchange answered 200 to a body carrying its own four field names,
 * which settled that the credentials were always fine and that its token
 * endpoint is not the OAuth password grant its guide prints. What it did not
 * settle is what the token is called in the answer — and asking costs
 * another day.
 *
 * So it is searched for rather than guessed at, which is safe because of how
 * narrowly a bearer token is shaped: a long unbroken string under a key that
 * says token. Anything that does not look like one is not considered, and a
 * response with nothing matching still fails rather than sending a field
 * that happened to be long.
 *
 * Exported for the tests, because picking the wrong string here would send
 * an arbitrary value from the response as an Authorization header.
 */
export function findToken(body: unknown): { path: string; value: string } | null {
  const found: { path: string; value: string; score: number }[] = [];

  const walk = (node: unknown, path: string, depth: number) => {
    if (depth > 3 || node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const here = path ? `${path}.${k}` : k;
      if (typeof v === "string") {
        /* A bearer token is long and has no whitespace. A name, a date or a
           status message fails one of those. */
        if (v.length < 20 || /\s/.test(v)) continue;
        const key = k.toLowerCase();
        const score = key.includes("access") && key.includes("token") ? 4
          : key.includes("token") ? 3
          : key.includes("jwt") ? 2
          /* A JWT identifies itself: three base64 segments. Worth taking
             even under a key that says nothing, since nothing else in a
             response looks like one. */
          : /^[\w-]+\.[\w-]+\.[\w-]+$/.test(v) ? 1
          : 0;
        if (score > 0) found.push({ path: here, value: v, score });
      } else {
        walk(v, here, depth + 1);
      }
    }
  };

  walk(body, "", 0);
  if (!found.length) return null;
  /* Best score wins; shallower wins a tie, since a wrapper's own token sits
     above anything nested inside it. */
  found.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  return { path: found[0].path, value: found[0].value };
}

/** The lifetime, under whichever of the usual names carries it. */
export function findExpiry(body: unknown): number | null {
  const names = ["expires_in", "expiresin", "expiry", "ttl", "validfor", "expiresat"];
  let out: number | null = null;
  const walk = (node: unknown, depth: number) => {
    if (depth > 3 || node === null || typeof node !== "object" || out !== null) return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (out !== null) return;
      if (names.includes(k.toLowerCase().replace(/[_-]/g, ""))) {
        const n = Number(v);
        /* Seconds, not a timestamp: anything past a year is an absolute date
           in disguise and would park the cache beyond any real lifetime. */
        if (Number.isFinite(n) && n > 0 && n < 400 * 86_400) { out = n; return; }
      } else if (typeof v === "object") {
        walk(v, depth + 1);
      }
    }
  };
  walk(body, 0);
  return out;
}

async function requestToken(): Promise<Token> {
  /* applicationId and accessSecret are the client id and secret, presented
     as Basic auth rather than in the body. */
  const basic = Buffer.from(`${APPLICATION_ID}:${ACCESS_SECRET}`, "utf8").toString("base64");

  const fields = {
    grant_type: "password",
    username: STAKEHOLDER_USERNAME,
    password: STAKEHOLDER_PASSWORD,
  };

  /*
   * Their guide shows a JSON body; the OAuth spec says form-encoded.
   *
   * RFC 6749 defines the token endpoint as taking
   * application/x-www-form-urlencoded, and most implementations refuse
   * anything else with a 400 — which is exactly what the exchange returned
   * for the JSON their own guide prints. A 400 is not a rejected
   * credential: a wrong secret is a 401, and this never got as far as
   * judging one.
   *
   * So both are attempted, documented shape first, because being wrong
   * about which one their server wants is not worth another round trip to
   * Dar. Whichever works is reported in the log so this can collapse to one
   * attempt once it is known.
   */
  const attempts: { label: string; headers: Record<string, string>; body: string }[] = [
    {
      label: "JSON body, Basic auth",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
      body: JSON.stringify(fields),
    },
    {
      label: "form body, Basic auth",
      headers: { authorization: `Basic ${basic}`,
                 "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    },
    /*
     * The third variant: client credentials in the body instead of the
     * header.
     *
     * RFC 6749 permits both and plenty of servers accept only this one. It
     * is worth trying because the alternative is another round trip to Dar
     * to ask which, and because a 400 with no error body at all is what a
     * gateway returns when a required field is simply absent — which is
     * what the client id would be, from its point of view, if it is
     * expected here rather than in the header.
     */
    {
      label: "form body, credentials in body",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...fields, client_id: APPLICATION_ID, client_secret: ACCESS_SECRET,
      }).toString(),
    },
    /*
     * The fourth: their own field names.
     *
     * Their 4000 is "validation error, missing or invalid field" from their
     * own envelope, which means their application read the body and did not
     * recognise what was in it — not a gateway, not a credential. The
     * environment they issued names exactly four values, and a service that
     * wraps every response in { code, success, data } may well take them
     * under those names rather than OAuth's.
     */
    {
      label: "JSON body, their own field names",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        applicationId: APPLICATION_ID,
        accessSecret: ACCESS_SECRET,
        stakeholderUsername: STAKEHOLDER_USERNAME,
        stakeholderPassword: STAKEHOLDER_PASSWORD,
      }),
    },
  ];

  /* Every attempt's outcome, because reporting only the last hid the fact
     that the documented shape may fail differently from the guesses — and
     which of them fails how is the whole of the evidence here. */
  const tried: string[] = [];
  let last: DseCustodyError | null = null;

  for (const attempt of attempts) {
    const res = await fetch(`${BASE_URL}${TOKEN_PATH}`, {
      method: "POST",
      headers: { accept: "application/json", ...attempt.headers },
      body: attempt.body,
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });

    const text = await res.text();
    let body: Record<string, unknown> = {};
    try { body = text ? JSON.parse(text) : {}; } catch { /* reported below */ }

    if (!res.ok) {
      /*
       * The server's own words, where it gives them.
       *
       * An OAuth failure carries `error` and `error_description`, and those
       * name the actual problem — "unsupported_grant_type",
       * "invalid_client" — far better than a status code can. Dropping them
       * was why a 400 read as a credential problem.
       */
      /*
       * Their words if they gave any, and otherwise the body itself.
       *
       * The first pass looked for OAuth's error fields and their envelope's
       * message, found none of them, and reported "it returned no reason" —
       * which was true and useless. A 400 carrying nothing an OAuth server
       * would send is itself the finding: it points at a gateway refusing
       * the request before the application saw it, and the only way to tell
       * is to look at what actually came back.
       */
      const named = [body.error, body.error_description, body.message, body.code]
        .filter((v): v is string => typeof v === "string" && v.length > 0);
      if (Array.isArray(body.errors)) named.push(...body.errors.map(String));

      /*
       * An HTML error page is summarised, not quoted.
       *
       * A gateway answers in HTML, and four attempts against a dead one put
       * four copies of an nginx 502 page on the desk — several hundred
       * characters of markup saying one thing. The title is the one thing
       * in it worth reading.
       */
      const raw = text.trim();
      const isHtml = (res.headers.get("content-type") ?? "").includes("html")
        || raw.startsWith("<");
      const title = raw.match(/<title>([^<]{1,120})<\/title>/i)?.[1]?.trim();
      const snippet = isHtml
        ? `${title ?? "an HTML error page"} — from a gateway, not the API`
        : raw.replace(/\s+/g, " ").slice(0, 200);
      console.error(`CSD token attempt [${attempt.label}] -> HTTP ${res.status}`,
        { contentType: res.headers.get("content-type"), body: text.slice(0, 2000) });

      const detail = named.length
        ? named.join(": ")
        : snippet
          ? (isHtml ? snippet : `the body was ${JSON.stringify(snippet)}`)
          : `the response was empty (content-type ${res.headers.get("content-type") ?? "none"})`;

      tried.push(`${attempt.label} → ${res.status} ${detail}`);
      last = new DseCustodyError(
        "auth_failed",
        res.status === 404
          ? `The token endpoint was not found at ${TOKEN_PATH} (404). The path is wrong, not the credentials.`
          : `The exchange refused the token request. ${tried.join(" · ")}`,
        res.status || 502,
      );

      /* A 404 is the path and no body shape will fix it; anything else is
         worth the second encoding before giving up. */
      if (res.status === 404) throw last;
      continue;
    }

    /*
     * A 200 is not a success here, and their guide says so outright: "check
     * the code field in the body, not only the HTTP status. Error results
     * can come back with HTTP 200."
     *
     * That was read, noted and then not implemented for the token call,
     * which is why a refusal arrived looking like a response with a missing
     * token. 4000 is a validation error and 4001 wants authentication;
     * neither is a token under an unfamiliar name.
     */
    const envelope = String(body.code ?? "");
    if (envelope && envelope !== "2000" && envelope !== "200") {
      const said = [body.message, ...(Array.isArray(body.errors) ? body.errors.map(String) : [])]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .join(": ");
      console.error(`CSD token attempt [${attempt.label}] -> HTTP 200 but code ${envelope}`,
        { body: text.slice(0, 2000) });
      tried.push(`${attempt.label} → ${envelope}${said ? ` ${said}` : ""}`);
      last = new DseCustodyError("auth_failed",
        `The exchange refused the token request. Tried: ${tried.join(" · ")}`, 400);
      continue;
    }

    const hit = findToken(body);

    if (!hit) {
      /* Key names only. The values are the credentials and a bearer token. */
      const nested = (body.data ?? {}) as Record<string, unknown>;
      console.error(`CSD token attempt [${attempt.label}] -> HTTP ${res.status}, no token found.`,
        "Top-level keys:", Object.keys(body), "data keys:", Object.keys(nested),
        "body:", text.slice(0, 2000));
      /*
       * Recorded and moved past, not thrown.
       *
       * Throwing here abandoned every shape after this one, so a request
       * that got a 200 without a usable token stopped the search even when
       * a later shape might have produced a real token.
       */
      tried.push(`${attempt.label} → ${res.status} no token in the body `
        + `(keys: ${[...Object.keys(body), ...Object.keys(nested)].join(", ") || "none"})`);
      last = new DseCustodyError("token_shape",
        `The exchange accepted a request but returned no usable token. Tried: ${tried.join(" · ")}`,
        502);
      continue;
    }

    /* The field it was found under, so this can stop searching once it is
       known — and so a wrong pick is visible rather than silent. */
    console.info(`CSD token obtained with: ${attempt.label}; token read from "${hit.path}".`);

    /* An absent or unparseable lifetime is treated as one hour rather than
       forever: a token believed valid past its life fails every call until
       something clears the cache. */
    const ttlS = findExpiry(body);
    const lifeMs = ttlS ? ttlS * 1000 : 3_600_000;

    const refresh = findToken({ r: (body.refresh_token ?? body.refreshToken
      ?? (body.data as Record<string, unknown> | undefined)?.refresh_token
      ?? (body.data as Record<string, unknown> | undefined)?.refreshToken) })?.value ?? null;

    return { value: hit.value, refresh, expiresAt: Date.now() + lifeMs };
  }

  if (last) {
    /*
     * Every shape failing the same way is one fact, not four.
     *
     * Listing them individually was right while they failed differently —
     * that difference is what identified the gateway. Once they agree,
     * repeating it four times buries the answer in its own evidence.
     */
    const outcomes = new Set(tried.map((t) => t.replace(/^[^→]*→\s*/, "")));
    const summary = outcomes.size === 1
      ? `every shape tried returned ${[...outcomes][0]}`
      : `Tried: ${tried.join(" · ")}`;
    throw new DseCustodyError(last.code,
      `The exchange returned no usable token — ${summary}.`, last.status);
  }
  throw new DseCustodyError("auth_failed", "The token request failed.", 502);
}

/**
 * Whether this deployment's credentials get a token, without returning one.
 *
 * For /api/health. Deliberately returns nothing: a health endpoint that
 * handed back a bearer would be a credential leak dressed as a diagnostic.
 * Goes through the ordinary path, so it shares the cache and the failure
 * cooldown and cannot hammer the exchange with its own requests.
 */
export async function probeToken(): Promise<void> {
  await authorization();
}

/**
 * One token fetch at a time.
 *
 * Several requests arriving on a cold cache would each authenticate, and if
 * the CSD rotates the token on issue — which we have asked about and do not
 * yet know — the later ones would invalidate the earlier, so a request would
 * fail holding a token that was valid when it was handed out.
 */
async function authorization(): Promise<string> {
  if (!dseCustodyConfigured) {
    throw new DseCustodyError("not_configured", "The DSE CSD API is not configured.", 503);
  }
  if (token && Date.now() < token.expiresAt - RENEW_MARGIN_MS) return token.value;

  /* Still inside the cooldown: the same answer, without asking again. */
  if (lastFailure && Date.now() - lastFailure.at < FAILURE_COOLDOWN_MS) {
    throw lastFailure.error;
  }

  if (!inFlight) {
    inFlight = requestToken().finally(() => { inFlight = null; });
  }
  try {
    token = await inFlight;
  } catch (e) {
    lastFailure = {
      at: Date.now(),
      error: e instanceof DseCustodyError
        ? e : new DseCustodyError("auth_failed", "The token request failed.", 502),
    };
    throw lastFailure.error;
  }
  lastFailure = null;
  return token.value;
}

/** Drops the cached token and any held failure, so the next call tries again. */
export function forgetToken(): void {
  token = null;
  lastFailure = null;
}

/* --------------------------------------------------------------- call -- */

/**
 * The CSD's own result codes, which ride inside a 200.
 *
 * A 401 arrives with an empty body and no code at all, so the transport
 * status and the result code both have to be read; neither alone is the
 * answer.
 */
const RESULT: Record<string, { code: string; message: string; retry: "no" | "backoff" | "verify" }> = {
  "2000": { code: "ok", message: "Accepted.", retry: "no" },
  "4000": { code: "validation", message: "A field is missing or invalid.", retry: "no" },
  "4001": { code: "unauthenticated", message: "Authentication required.", retry: "no" },
  "5000": { code: "csd_error", message: "The CSD reported a server error.", retry: "verify" },
};

/**
 * The shape every call comes back in.
 *
 * `code` carries the result and `errors` the detail; the HTTP status does
 * not, and their guide says so outright — an error can arrive with HTTP 200.
 * So the body is read first and the status only consulted for transport
 * failures.
 *
 * `data.upstream.accepted` is the CSD's own answer, as distinct from the
 * exchange's. Their guide calls it the final confirmation.
 */
type Envelope<T> = {
  code?: string | number;
  success?: boolean;
  message?: string;
  data?: T;
  errors?: unknown;
  requestId?: string;
} & Record<string, unknown>;

type CallOpts = {
  retried?: boolean;
  /**
   * GET sends `body` as a query string rather than a JSON body. The
   * exchange is not consistent about this: everything under /trading and
   * /pledge-instructions is a POST with a JSON body, but the pledge
   * holdings reader is a GET with ?cdsAccount=.
   */
  method?: "GET" | "POST";
  /**
   * Which envelope codes mean success. 2000 everywhere except the pledge
   * holdings reader, which answers 7000 with a perfectly good payload.
   * Hard-coding 2000 here is what made that endpoint look broken.
   */
  ok?: readonly string[];
};

async function call<T>(
  path: string, body: unknown, opts: CallOpts = {},
): Promise<{ data: T; requestId: string | null }> {
  const bearer = await authorization();
  const method = opts.method ?? "POST";
  const accepted = opts.ok ?? ["2000"];

  let url = `${BASE_URL}${path}`;
  if (method === "GET" && body && typeof body === "object") {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (v !== null && v !== undefined) q.set(k, String(v));
    }
    const qs = q.toString();
    if (qs) url += `?${qs}`;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        accept: "application/json",
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    /*
     * A timeout is the dangerous case and is marked as such.
     *
     * The instruction may well have been taken; we simply never saw the
     * answer, and with no idempotency key and no lookup by our own reference
     * there is nothing to ask. "verify" tells the caller to read the holdings
     * — and never to resend, which is what would pledge twice.
     */
    throw new DseCustodyError(
      "unreachable",
      e instanceof Error && e.name === "TimeoutError"
        ? "The CSD did not answer in time. The instruction may still have been taken."
        : "The CSD could not be reached.",
      504,
      "verify",
    );
  }

  const text = await res.text();

  /* 401 with an empty body is their way of saying the token is no longer
     accepted. Worth one fresh token and one retry; twice means it is not the
     token. */
  if (res.status === 401) {
    forgetToken();
    if (!opts.retried) return call<T>(path, body, { ...opts, retried: true });
    throw new DseCustodyError("unauthenticated", "The CSD rejected the token twice.", 401);
  }

  let parsed: Envelope<T> = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* handled below */ }

  if (!res.ok) {
    throw new DseCustodyError(
      "http_error",
      `The CSD returned ${res.status}.`,
      res.status,
      res.status >= 500 ? "verify" : "no",
    );
  }

  const result = String(parsed.code ?? "");
  const known = RESULT[result];
  if (!accepted.includes(result)) {
    throw new DseCustodyError(
      known?.code ?? "unknown_result",
      /* Their message where there is one: the full code list is still to
         come, so an unrecognised code must carry its own number through
         rather than be flattened to "failed". */
      String(parsed.message ?? known?.message ?? `The CSD returned result code ${result || "none"}.`)
        + (Array.isArray(parsed.errors) && parsed.errors.length
            ? ` (${parsed.errors.map(String).join("; ")})` : ""),
      200,
      known?.retry ?? "verify",
    );
  }

  /* The requestId is what DSE support asks for, and their guide says to log
     every one. It rides out with the data so a caller can store it beside
     whatever the call produced. */
  return { data: (parsed.data ?? null) as T, requestId: parsed.requestId ?? null };
}

/* ----------------------------------------------------------- holdings -- */

export type SecurityHolding = {
  symbol: string;
  totalBalance: number;
  /** Sellable: not pledged, not reserved, not already committed to a trade. */
  freeBalance: number;
  /** The figure that backs issued tokens, and the only evidence of a lock. */
  pledgedBalance: number;
  reservedBalance: number;
  pendingSale: number;
  pendingBuy: number;
  /** Whose safe custody the holding sits under, as the CSD reports it. */
  brokerName: string | null;
  /** The session's price band. Present on the live rows; null if omitted. */
  minPriceLimit: number | null;
  maxPriceLimit: number | null;
};

type HoldingRow = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const maybeNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const str = (v: unknown): string | null => {
  const t = typeof v === "string" ? v.trim() : "";
  return t === "" ? null : t;
};

/**
 * The ticker out of a holdings row.
 *
 * `securityId` is what UAT actually returns — "VODA", "TOL", "AFRIPRISE" —
 * alongside an identical `securityName`. The other three names were written
 * from the guide, where the holdings response is not given a field list, and
 * none of them appear in a live row. They are kept because a bond or a
 * different environment may well use them, but `securityId` leads: reading
 * the wrong field here does not fail, it silently reports an account as
 * holding nothing, which reads as every pledge having been released.
 */
const symbolOf = (r: HoldingRow): string =>
  (str(r.securityId) ?? str(r.security) ?? str(r.securityCode)
    ?? str(r.symbol) ?? str(r.securityName) ?? "").toUpperCase();

/**
 * What the CSD says an account holds, by security.
 *
 * The authoritative answer to the question `custody.ts` currently answers
 * from a filed document. Note that it is keyed by an investor CDS account —
 * which account our own omnibus is readable under is a question outstanding
 * with the exchange, since the shares sit beneath a broker's safe-custody
 * account rather than an investor's.
 */
export async function holdingsByCds(account: CdsAccount): Promise<SecurityHolding[]> {
  /*
   * Two endpoints, because neither one answers the whole question.
   *
   * trading/holdings/by-cds is the rich one — broker, price band, reserved,
   * pending. Its rows do carry a `pledgedBalance`, so the field name we read
   * there was never wrong; the figure has simply stayed 0 through two
   * accepted pledge instructions and a manual one. And a security whose
   * shares are *entirely* pledged drops out of that response altogether:
   * AFRIPRISE held 10 free shares on 5 Dec 2026 and was absent on 6 Dec,
   * with no zero row left behind to notice. A reader that cannot
   * distinguish a lock from a sale is no use for custody.
   *
   * pledge/holdings is the one that reports the lock. DSE gave us the path
   * on 11 Dec 2026 with their own production response for a manual pledge:
   * AFRIPRISE total 0, free 0, pledge 22.
   *
   * Reading only the first silently reports every pledge as missing, which
   * is the direction that lets a pledged share be sold. So both are read and
   * merged, and a failure on either leg throws rather than defaulting the
   * pledge figure to zero.
   */
  const [rows, locks] = await Promise.all([
    call<HoldingRow[] | { holdings?: HoldingRow[] }>(
      "/stakeholder/api/v1/trading/holdings/by-cds",
      { cdsAccount: account },
    ).then(({ data }) => (Array.isArray(data) ? data : (data?.holdings ?? []))),
    pledgeHoldings(account),
  ]);

  return mergePledges(parseHoldings(rows), locks);
}

/**
 * Overlay the pledge figures onto the trading rows.
 *
 * A security that appears only in the pledge response is carried through as
 * a holding in its own right — that is the fully-pledged case, and dropping
 * it is how a lock becomes invisible.
 */
export function mergePledges(
  holdings: SecurityHolding[], locks: PledgedHolding[],
): SecurityHolding[] {
  const bySymbol = new Map(locks.map((l) => [l.symbol, l]));
  const merged = holdings.map((h) => {
    const lock = bySymbol.get(h.symbol);
    bySymbol.delete(h.symbol);
    return lock ? { ...h, pledgedBalance: lock.pledgeBalance } : h;
  });

  for (const lock of bySymbol.values()) {
    merged.push({
      symbol: lock.symbol,
      totalBalance: lock.totalBalance,
      freeBalance: lock.freeBalance,
      pledgedBalance: lock.pledgeBalance,
      reservedBalance: 0,
      pendingSale: 0,
      pendingBuy: 0,
      brokerName: lock.broker,
      minPriceLimit: null,
      maxPriceLimit: null,
    });
  }
  return merged;
}

/* --------------------------------------------------- pledged positions -- */

/** A row of `pledge/holdings` — the only place the CSD reports a lock. */
export type PledgedHolding = {
  symbol: string;
  /** Shares locked against a pledge. The figure that backs issued tokens. */
  pledgeBalance: number;
  freeBalance: number;
  /**
   * The CSD's total, which EXCLUDES the pledged shares: the AFRIPRISE row
   * DSE sent from production on 11 Dec 2026 reads total 0, free 0, pledge
   * 22 for a holding of 22. So the shares an account really has is
   * totalBalance + pledgeBalance, and `totalBalance` alone is the free
   * float. Left exactly as reported rather than recomputed — an invented
   * total would be indistinguishable from a real one in the oversight view.
   */
  totalBalance: number;
  broker: string | null;
};

/**
 * What is pledged under an account, by security.
 *
 * GET, query string, envelope code 7000 — none of which matches the rest of
 * the API, so it gets its own call options rather than being bent to fit.
 */
export async function pledgeHoldings(account: CdsAccount): Promise<PledgedHolding[]> {
  const { data } = await call<HoldingRow[] | { holdings?: HoldingRow[] }>(
    "/stakeholder/api/v1/pledge/holdings",
    { cdsAccount: account },
    /* 2000 is allowed alongside 7000 so that an exchange that later
       normalises its codes does not read as a failure. */
    { method: "GET", ok: ["7000", "2000"] },
  );
  const rows = Array.isArray(data) ? data : (data?.holdings ?? []);
  return parsePledgeHoldings(rows);
}

/**
 * Their field names, which differ from the trading endpoint's for the same
 * quantities: `instrument` not `securityId`, `pledgeBalance` not
 * `pledgedBalance`. The trading names are accepted as fallbacks in case the
 * two are reconciled later, but the pledge names lead.
 */
export function parsePledgeHoldings(rows: HoldingRow[]): PledgedHolding[] {
  return rows
    .map((r: HoldingRow) => ({
      symbol: (str(r.instrument) ?? symbolOf(r)).toUpperCase(),
      pledgeBalance: num(r.pledgeBalance ?? r.pledgedBalance),
      freeBalance: num(r.freeBalance),
      totalBalance: num(r.totalBalance),
      broker: str(r.broker) ?? str(r.brokerCode),
    }))
    .filter((h: PledgedHolding) => h.symbol !== "");
}

/** What is pledged for one security, or null if the account has no row. */
export async function pledgedOf(
  account: CdsAccount, symbol: string,
): Promise<PledgedHolding | null> {
  const want = symbol.toUpperCase();
  return (await pledgeHoldings(account)).find((h) => h.symbol === want) ?? null;
}

/**
 * The mapping from their rows to ours, separated from the call so the field
 * names can be tested against a captured UAT response rather than guessed.
 */
export function parseHoldings(rows: HoldingRow[]): SecurityHolding[] {
  return rows.map((r: HoldingRow) => ({
    symbol: symbolOf(r),
    totalBalance: num(r.totalBalance),
    freeBalance: num(r.freeBalance),
    pledgedBalance: num(r.pledgedBalance),
    reservedBalance: num(r.reservedBalance),
    pendingSale: num(r.pendingSale),
    pendingBuy: num(r.pendingBuy),
    brokerName: str(r.brokerName),
    minPriceLimit: maybeNum(r.minPriceLimit),
    maxPriceLimit: maybeNum(r.maxPriceLimit),
  }))
    /*
     * Shares only. The field exists because the same account can hold bonds,
     * where the balances are nominal amounts rather than a share count —
     * pledging 120 of those is not pledging 120 of anything we tokenise.
     * Anything that is not SHARES is dropped rather than misread.
     */
    .filter((h: SecurityHolding, i: number) => {
      const t = str(rows[i].balanceType);
      return h.symbol !== "" && (t === null || t.toUpperCase() === "SHARES");
    });
}

/** One security out of an account's holdings, or null if it holds none. */
export async function holdingOf(
  account: CdsAccount, symbol: string,
): Promise<SecurityHolding | null> {
  const all = await holdingsByCds(account);
  const want = symbol.toUpperCase();
  return all.find((h) => h.symbol === want) ?? null;
}

/* ------------------------------------------------------------- pledge -- */

/**
 * The whole-share quantity to pledge against a fractional book.
 *
 * Customers hold fractional claims — a 10,000 TZS order for a 2,750 TZS share
 * is 3.63 of it — and the CSD accepts whole numbers only. So the lock has to
 * be rounded, and the direction is a solvency question rather than a
 * presentation one: rounding down leaves the book short by up to a share per
 * security, which is the difference between every position being backed and
 * not. The remainder is CAPX's own inventory, which the treasury already
 * carries elsewhere.
 */
export function pledgeQuantityFor(claimedShares: number): number {
  if (!(claimedShares > 0)) return 0;
  return Math.ceil(claimedShares - 1e-9);
}

/**
 * The body both instructions take — a hold and a release are identical
 * except for the path.
 *
 * ## The field mapping, now settled
 *
 * Two of these mean the opposite of what they read like, and their guide and
 * their email said opposite things about which.
 *
 *   The guide (v1.0) called `csdAccount` the "investor's CSD (safe custody)
 *   account number", example 123456, and `brokerCode` the "broker code of
 *   the pledgor", example BRK001.
 *
 *   Their email said the names were confusing and gave the reverse.
 *
 * A working request from DSE settled it in the email's favour: `csdAccount`
 * carried B21/C, which is a broker's safe-custody account, and `brokerCode`
 * carried 769401, which is an account number. So the guide is wrong on this
 * point, and it is the guide that a future reader will find first.
 *
 * The first accepted hold then explained *why*. On 5 Dec 2026 we sent
 * `brokerCode: "769401", csdAccount: "B21/C"` and the CSD echoed back, in
 * its own reply nested inside theirs:
 *
 *     "broker_code" : "B21/C",
 *     "csd_account" : "769401",
 *
 * The exchange swaps the two before forwarding. So the CSD's names are the
 * intuitive ones, and agree with `holdings/by-cds` — which takes 769401 as
 * `cdsAccount` and echoes `"csdAccount":"769401"` — while the exchange's
 * REST layer has them crossed. Both halves of the contradiction were true
 * of their own layer, which is why the guide and the email could not be
 * reconciled by reading.
 *
 * The practical consequence: do not "fix" this mapping to match either the
 * guide or the holdings endpoint. It is correct precisely because it looks
 * wrong, and `parseCsdReply` asserts nothing about it — the only check that
 * a pledge landed is the pledged balance moving.
 *
 * The arguments below are therefore named for what they hold rather than for
 * the field they land in, and the mapping happens in one place. If DSE ever
 * corrects the swap, that is two lines.
 */
export type PledgeRequest = {
  /** ISIN, not a ticker: the CSD identifies securities by TZ0000000001. */
  securityIsin: string;
  /** The security's short name, which the instruction also carries. */
  securityDesc: string;
  /** Whole shares. A fraction is refused rather than silently truncated. */
  quantity: number;
  /** The investor whose holding is pledged — 769401. Sent as `brokerCode`. */
  investorAccount: string;
  /** The broker's safe-custody account the shares sit in — B21/C. Sent as
      `csdAccount`. */
  custodyAccount: string;
};

export type PledgeAccepted = {
  /** BALANCE for a hold, RELEASE for a release. */
  action: string;
  /**
   * Whether the CSD itself accepted it, which their guide calls the final
   * confirmation — as distinct from the 2000, which is only the exchange
   * saying it took the instruction. Null when the CSD said nothing either
   * way, which their notes say to treat as unconfirmed rather than as a yes.
   */
  upstreamAccepted: boolean | null;
  /** The CSD's own result code and message, where it gave one. */
  upstreamCode: string | null;
  upstreamMessage: string | null;
  /**
   * The CSD's own reply, parsed out of the JSON string nested in theirs.
   * `csd.transactionId` is what to quote to DSE about one instruction, and
   * `csd.status` is "SENT" — queued, not applied.
   */
  csd: CsdReply;
  tradeDate: string | null;
  settlementDate: string | null;
  /** Log it: their guide asks for it on every support conversation. */
  requestId: string | null;
};

/**
 * The CSD's own verdict, out of an envelope the exchange has already called
 * a success.
 *
 * Their guide documents `upstream.accepted`, a boolean. UAT sends no such
 * field: on 30 Nov 2026 a hold came back `code: "2000", message: "Pledge
 * instruction accepted"` at the exchange, carrying
 * `upstream: { code: "6001", message: "Pledge balance upstream rejected
 * (502)" }` — the CSD refusing it outright — and the holdings did not move.
 *
 * Reading only `accepted` leaves that as null, which is "no answer" and
 * means the desk waits and polls for a lock that was refused a second after
 * it was asked for. So a `code` is read as the answer when the boolean is
 * absent: 2000 is a yes, anything else is a no. The boolean still wins where
 * both are present, since it is the documented field.
 */
/**
 * The CSD's own reply, which arrives as a JSON string inside their JSON.
 *
 * `data.upstream.upstream` is a string, CRLFs and all, holding the CSD's
 * whole response. Captured 5 Dec 2026 from the first accepted hold:
 *
 *     { "error": false, "success": true, "statusCode": "600",
 *       "message": "Pledge balance instruction sent successfully",
 *       "data": { "transaction_id": "20261205153920791GIO",
 *                 "processing_id": "1688169", "status": "SENT",
 *                 "queue_name": "securities_settlement_queue", ... } }
 *
 * Worth parsing for two reasons. The ids are the CSD's own references and
 * the only handle for asking DSE about one instruction — the exchange's
 * requestId identifies our call to the exchange, not the thing queued
 * behind it. And `status` is "SENT", not applied: the instruction is on a
 * settlement queue, so an accepted hold is a promise rather than a lock,
 * which is the whole reason confirmation reads the holdings.
 *
 * Returns nulls rather than throwing on anything unexpected. A reference we
 * failed to parse is worth less than a pledge we refused to record.
 */
export type CsdReply = {
  statusCode: string | null;
  message: string | null;
  /** SENT, and whatever else their queue reports once we have seen it. */
  status: string | null;
  transactionId: string | null;
  processingId: string | null;
  queueName: string | null;
  /** Their own error text, which is null on the accepted path. */
  errorMessage: string | null;
};

export function parseCsdReply(raw: unknown): CsdReply {
  const empty: CsdReply = {
    statusCode: null, message: null, status: null,
    transactionId: null, processingId: null, queueName: null, errorMessage: null,
  };

  let o: Record<string, unknown>;
  if (raw && typeof raw === "object") {
    o = raw as Record<string, unknown>;
  } else if (typeof raw === "string" && raw.trim()) {
    try { o = JSON.parse(raw) as Record<string, unknown>; } catch { return empty; }
    if (!o || typeof o !== "object") return empty;
  } else {
    return empty;
  }

  const d = (o.data && typeof o.data === "object" ? o.data : {}) as Record<string, unknown>;
  const text = (v: unknown): string | null => {
    if (typeof v === "number") return String(v);
    const t = typeof v === "string" ? v.trim() : "";
    return t === "" ? null : t;
  };

  return {
    statusCode: text(o.statusCode),
    message: text(o.message),
    status: text(d.status),
    transactionId: text(d.transaction_id),
    processingId: text(d.processing_id),
    queueName: text(d.queue_name),
    errorMessage: text(d.error_message),
  };
}

export function upstreamVerdict(
  upstream: Record<string, unknown> | null,
): { accepted: boolean | null; code: string | null; message: string | null } {
  const code = typeof upstream?.code === "string" || typeof upstream?.code === "number"
    ? String(upstream.code).trim() : null;
  const message = typeof upstream?.message === "string" && upstream.message.trim()
    ? upstream.message.trim() : null;
  const accepted = typeof upstream?.accepted === "boolean"
    ? upstream.accepted
    : code ? code === "2000" : null;
  return { accepted, code: code || null, message };
}

const PLEDGE_PATH = {
  hold: "/stakeholder/api/v1/pledge-instructions/balance",
  release: "/stakeholder/api/v1/pledge-instructions/release",
} as const;

/**
 * Places or releases a pledge. **Neither locks or unlocks anything on its
 * own return.**
 *
 * A 2000 means the exchange accepted the instruction. `upstreamAccepted`
 * says the CSD did, which is stronger and is what their guide calls final —
 * and their email says validation continues during processing even then. The
 * two statements do not agree, so this returns both and lets the caller
 * require the holdings to move as well: see confirmPledge. Believing the
 * weaker of two conflicting assurances costs a wasted poll, believing the
 * stronger one costs tokens minted against shares that were never locked.
 *
 * Their guide is explicit that a timeout must not be retried automatically.
 * The caller is expected to have recorded its intent before calling, because
 * there is no lookup by our own reference to ask with afterwards.
 */
async function instruct(
  kind: "hold" | "release", req: PledgeRequest,
): Promise<PledgeAccepted> {
  if (!DSE_BPID) {
    throw new DseCustodyError("not_configured", "No BPID is configured for CAPX.", 503);
  }
  if (!Number.isInteger(req.quantity) || req.quantity <= 0) {
    throw new DseCustodyError(
      "fractional_quantity",
      `The CSD accepts whole shares only; ${req.quantity} was given. `
      + `Round with pledgeQuantityFor() so the lock covers the claims rather than trailing them.`,
      400,
    );
  }
  if (!req.securityIsin.trim()) {
    throw new DseCustodyError(
      "no_isin",
      `No ISIN is recorded for this security, and the CSD will not take a ticker.`,
      400,
    );
  }

  /*
   * The one place meaning becomes a wire field. See the note on
   * PledgeRequest: these two assignments are what change if DSE confirms
   * their email rather than their guide.
   */
  const { data, requestId } = await call<Record<string, unknown>>(PLEDGE_PATH[kind], {
    securityIsin: req.securityIsin.trim().toUpperCase(),
    securityDesc: req.securityDesc,
    quantity: req.quantity,
    /* Their names, which mean the opposite of what they read like. */
    brokerCode: req.investorAccount,
    csdAccount: req.custodyAccount,
    pledgeeBpid: DSE_BPID,
  });

  const upstream = (data?.upstream ?? null) as Record<string, unknown> | null;
  const verdict = upstreamVerdict(upstream);
  /* Their own reply is nested one level deeper, as a string. On the rejected
     path there is no such field and this is all nulls. */
  const csd = parseCsdReply(upstream?.upstream);
  const field = (k: string) => (typeof data?.[k] === "string" ? data[k] as string : null);

  return {
    action: field("action") ?? (kind === "hold" ? "BALANCE" : "RELEASE"),
    upstreamAccepted: verdict.accepted,
    upstreamCode: verdict.code ?? csd.statusCode,
    /* Their outer message on a refusal, the CSD's own on the accepted path:
       "Pledge balance instruction sent successfully" is more use to a desk
       than the exchange's "Pledge instruction accepted", which is true of
       every call that reaches them. */
    upstreamMessage: verdict.message ?? csd.message,
    csd,
    tradeDate: field("tradeDate"),
    settlementDate: field("settlementDate"),
    requestId,
  };
}

/** Locks a quantity in CAPX's favour. Confirm before minting against it. */
export const pledge = (req: PledgeRequest) => instruct("hold", req);

/**
 * Releases a previously pledged quantity.
 *
 * Identified by security, quantity and accounts rather than by a reference
 * to the hold that placed it — the instruction carries no pledge id, so
 * there is nothing to quote. A release is therefore a statement about a
 * quantity, not about a particular earlier pledge, and the burn it follows
 * has to be reconciled against the holdings rather than against a chain of
 * instruction ids.
 */
export const releasePledge = (req: PledgeRequest) => instruct("release", req);

export type PledgeConfirmation = {
  confirmed: boolean;
  /** What the CSD says is pledged now. */
  pledgedBalance: number;
  /** What it said before the instruction, for the comparison. */
  wasPledged: number;
  shortBy: number;
};

/**
 * The evidence a pledge actually happened.
 *
 * Reads the CSD's holdings and asks whether `pledgedBalance` has risen by at
 * least what was asked for. Deliberately a comparison against a figure taken
 * *before* the instruction rather than a check that the total looks about
 * right: a security can be pledged for several reasons at once, and an
 * absolute threshold would read somebody else's lock as ours.
 *
 * This runs even when the instruction came back with `upstreamAccepted`
 * true, which their guide calls the final confirmation. Their email says
 * validation continues inside the CSD after acceptance, and the two
 * statements cannot both be complete. The cost of believing the weaker one
 * is a poll that was not needed; the cost of believing the stronger one, if
 * it turns out to be the email that was right, is tokens minted against
 * shares nothing locked. So the holdings are read either way.
 *
 * An unconfirmed result is not a failure. The CSD may still be processing,
 * so "not yet" and "rejected" look identical here until they tell us how
 * rejections are communicated — which is why this reports what it saw and
 * refuses to guess which. The caller waits, and escalates to a person rather
 * than resending: their guide says not to retry automatically, and there is
 * no lookup by our own reference to ask with.
 */
export async function confirmPledge(args: {
  investorAccount: CdsAccount;
  symbol: string;
  quantity: number;
  wasPledged: number;
}): Promise<PledgeConfirmation> {
  const holding = await holdingOf(args.investorAccount, args.symbol);
  const pledgedBalance = holding?.pledgedBalance ?? 0;
  const gained = pledgedBalance - args.wasPledged;
  return {
    confirmed: gained >= args.quantity,
    pledgedBalance,
    wasPledged: args.wasPledged,
    shortBy: Math.max(0, args.quantity - gained),
  };
}

/**
 * The mirror, for a release: has the pledged balance actually fallen?
 *
 * Needed as its own function rather than a negated confirmPledge because the
 * comparison runs the other way and a sign error here would report a lock
 * still in place as released — which is the direction that lets a share be
 * sold twice.
 */
export async function confirmRelease(args: {
  investorAccount: CdsAccount;
  symbol: string;
  quantity: number;
  wasPledged: number;
}): Promise<PledgeConfirmation> {
  const holding = await holdingOf(args.investorAccount, args.symbol);
  const pledgedBalance = holding?.pledgedBalance ?? 0;
  const freed = args.wasPledged - pledgedBalance;
  return {
    confirmed: freed >= args.quantity,
    pledgedBalance,
    wasPledged: args.wasPledged,
    shortBy: Math.max(0, args.quantity - freed),
  };
}


/**
 * Why a call to the exchange did not work, in a sentence with a next step.
 *
 * An unreadable exchange is reported as unreadable everywhere else in this
 * codebase, deliberately: treating it as zero would read as a total breach
 * when it is a network problem. But "could not be read" is where the
 * investigation starts, not where it ends, and swallowing the cause leaves
 * the desk with nothing to act on — the first time this ran against real
 * credentials it said exactly that and nothing more.
 *
 * So the cause is named for CAPX's own desk. It never reaches the exchange's
 * oversight portal, which has no business seeing which of our settings is
 * wrong.
 */
export function describeCsdFailure(e: unknown): string {
  if (e instanceof DseCustodyError) {
    switch (e.code) {
      case "not_configured":
        return "the CSD credentials are not all set on this deployment";
      /*
       * The thrown message, not a sentence written here.
       *
       * requestToken already distinguishes a 401 from a 404 from a 200 it
       * could not parse, and each points somewhere different. Restating it
       * as one fixed line threw that away and sent somebody to check an
       * application id over what may have been a wrong path.
       */
      case "auth_failed":
      case "token_shape":
        return e.message;
      case "unauthenticated":
        return "the exchange rejected the access token twice, which usually means the "
          + "stakeholder username or password is wrong";
      case "bad_account":
        return `the configured account was refused: ${e.message}`;
      case "unreachable":
        return "the exchange did not answer";
      case "validation":
        return `the exchange refused the request: ${e.message}`;
      case "csd_error":
        return "the CSD reported a server error";
      default:
        return e.message;
    }
  }
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const first = raw.split("\n")[0].trim();
  return first.length > 160 ? `${first.slice(0, 157)}\u2026` : first || "the call failed";
}
