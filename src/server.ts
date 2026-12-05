// For the host app's SERVER, not for the browser. No dependencies.
//
// 1. forwardEvents: the body of the app's own route that the emitter posts to.
// 2. buildSearchedEvent: a search, which only a service may record.
import { CONTRACT_VERSION, LIMITS, UUID } from "./contract";
import { randomUuid, utf8Length } from "./envelope";

// ── 1. The app's route ──────────────────────────────────────────────────────
//
// The rule: the app's token never reaches page script. The browser posts its
// events to its own app with its session cookie; the app's server forwards
// them to the records endpoint with the token it already holds.
//
// ⛔ BEFORE calling forwardEvents the route must, itself:
//   - verify its own session, and check its expiry as strictly as the records
//     endpoint does (answer 401 when there is none or it has ended);
//   - refuse anyone who is not a student, and every staff preview (403).
// forwardEvents cannot do these: it does not know the app's session.
//
// What it does:
//   - refuses a request that is not same-origin (`Sec-Fetch-Site` must be
//     `same-origin`; where a browser sends no such header, `Origin` must be
//     exactly `allowedOrigin`, which the app must pass) or is not
//     `application/json`. A session cookie alone does not prove the page was
//     ours: another subdomain of the same domain is "same-site" and its
//     requests can carry the cookie, and a plain form post can carry valid
//     JSON as text/plain;
//   - forwards the body UNCHANGED with the server-held token, and passes the
//     answer back. It sends no header the browser supplied (no cookie, no
//     forwarded address, no user agent) and adds nothing about who the person
//     is: the records endpoint takes the person from the token alone.

export interface ForwardOptions {
  /** The full address of the records ingest endpoint. */
  endpoint: string;
  /**
   * Returns the token the app's server holds for this signed-in student, or
   * null when there is none. Called a second time with `{ fresh: true }` when
   * the endpoint refuses the first token: renew it then if the app can.
   */
  getToken: (options: { fresh: boolean }) => Promise<string | null | undefined> | string | null | undefined;
  /**
   * Required. The app's own public origin, exactly as the browser writes it:
   * scheme, lower-case host and any port, with no path and no trailing slash,
   * for example `https://portal.example`. Used only for a browser that sends
   * no `Sec-Fetch-Site`: its `Origin` header must equal this exactly.
   *
   * It is never taken from the request. Behind a proxy that ends HTTPS before
   * the app (or rewrites the host), the request's own address is not the one
   * the browser used, and every genuine request from an older browser would be
   * refused.
   */
  allowedOrigin: string;
  /** Told when the endpoint cannot be used, so the app can log it. Never told about a person. */
  onError?: (error: { code: "upstream_unauthorised" | "unavailable"; status?: number }) => void;
  /** Largest body forwarded. Default 256 kB, the endpoint's own limit. */
  maxBodyBytes?: number;
  /** How long to wait for the endpoint. Default 10 seconds. */
  timeoutMs?: number;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

const BEARER = /^[A-Za-z0-9._~+/=-]+$/;
/** How long the browser is asked to stay away when the endpoint refuses the server's token. */
export const UPSTREAM_UNAUTHORISED_RETRY_SECONDS = 300;

function answer(status: number, body?: unknown, extra: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "cache-control": "no-store", ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
  });
}

/**
 * Throws when `allowedOrigin` is missing or is not a bare http(s) origin. A
 * setup fault, raised on every call (not only for an older browser) so it is
 * found the first time the route runs.
 */
function ownOrigin(value: unknown): string {
  const hint = 'forwardEvents: options.allowedOrigin is required: the app\'s own public origin, for example "https://portal.example"';
  if (typeof value !== "string" || value === "") throw new TypeError(`${hint}. It is never taken from the request.`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`${hint}. Got ${JSON.stringify(value)}, which is not an address.`);
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== value) {
    throw new TypeError(`${hint}, with no path or trailing slash and a lower-case host. Got ${JSON.stringify(value)}.`);
  }
  return value;
}

/** The route's work after its own session checks: Request in, Response out. */
export async function forwardEvents(request: Request, options: ForwardOptions): Promise<Response> {
  const own = ownOrigin(options.allowedOrigin);
  if (request.method !== "POST") return answer(405, undefined, { allow: "POST" });
  // ⛔ Only our own pages. Anything else is refused before the body is read.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) {
    // The browser said where the request came from. Only our own origin will do,
    // whatever the Origin header says.
    if (site !== "same-origin") return answer(403);
  } else {
    // An older browser (Safari before 16.4) sends no Sec-Fetch-Site. Then, and
    // only then, the Origin header must be exactly the app's own origin, as the
    // app declared it. A request with neither header is refused.
    const origin = request.headers.get("origin");
    if (!origin || origin !== own) return answer(403);
  }
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return answer(415);

  const max = options.maxBodyBytes ?? LIMITS.maxBodyBytes;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return answer(413, { error: "too_large" });
  let body: string;
  try {
    body = await request.text();
  } catch {
    return answer(400, { error: "bad_body" });
  }
  if (utf8Length(body) > max) return answer(413, { error: "too_large" });
  if (body === "") return answer(400, { error: "bad_body" });

  const report = (error: { code: "upstream_unauthorised" | "unavailable"; status?: number }): void => {
    try {
      options.onError?.(error);
    } catch { /* a logging fault never changes the answer */ }
  };
  const tokenFor = async (fresh: boolean): Promise<string | null> => {
    try {
      const token = await options.getToken({ fresh });
      return typeof token === "string" && BEARER.test(token) ? token : null;
    } catch {
      return null;
    }
  };
  const call = (token: string): Promise<Response> => (options.fetch ?? globalThis.fetch)(options.endpoint, {
    method: "POST",
    // ⛔ These headers and no others. Nothing is copied from the browser's request.
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
    redirect: "error", // the token is never sent on to a second address
    cache: "no-store",
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });

  const token = await tokenFor(false);
  // No token for this request: as far as the browser is concerned, the session has ended.
  if (!token) return answer(401);

  let upstream: Response;
  try {
    upstream = await call(token);
    if (upstream.status === 401) {
      // The endpoint refused the server's token. Ask the app for a fresh one and try once more.
      const fresh = await tokenFor(true);
      if (fresh) upstream = await call(fresh);
    }
  } catch {
    report({ code: "unavailable" });
    return answer(503, { error: "unavailable" });
  }

  if (upstream.status === 401) {
    // Still refused. That is this app's fault, not the student's, and 401 is
    // kept to mean "your session with this app has ended". The browser is told
    // to stay away for a while; it stops for the page after three of these.
    report({ code: "upstream_unauthorised", status: 401 });
    return answer(503, { error: "upstream_unauthorised" }, { "retry-after": String(UPSTREAM_UNAUTHORISED_RETRY_SECONDS) });
  }

  const retryAfter = upstream.headers.get("retry-after");
  let text: string | undefined;
  try {
    text = await upstream.text();
  } catch { /* no body */ }
  return answer(upstream.status, text ? text : undefined, retryAfter ? { "retry-after": retryAfter } : {});
}

// ── 2. Search ───────────────────────────────────────────────────────────────
//
// A search is recorded with its words, and only a service may record it: the
// browser's route refuses the verb. The service that runs the search writes
// the event itself, with its own database login. This only builds that event,
// to the contract's shape, so every service builds it the same way. It sends
// nothing.
//
// ⛔ Search words are the one place the record holds what a student wrote.
// They belong to the detailed trail and are never copied into a summary.
//
// The store keeps the words apart from the event, and the aim is that a row of
// words cannot be matched back to the person's event. So the event carries
// nothing that fingerprints the words: no length, and the result count only
// as a coarse band ("0", "1-5", "6+"). And words that look like they hold an
// identifier (an `@`, or a run of six or more digits: an email address, a
// student or phone number) are not recorded at all. The event still says a
// search happened.

export interface SearchedInput {
  /** The words searched. */
  query: string;
  resultCount: number;
  /** The page view the search was run from, when the service knows it. */
  viewId?: string;
  /** When it happened, in milliseconds since the epoch. Default: now. */
  occurredAt?: number;
}

/** A `searched` event for the store's service path. No person in it: the service passes the login beside it. */
export interface SearchedEvent {
  event_id: string;
  occurred_at: string;
  verb: "searched";
  view_id?: string;
  /** `query` is absent when the words look like they hold an identifier. */
  payload: { query?: string; result_band: ResultBand };
  contract_version: string;
}

/** The result count, banded so that it cannot single out one search. */
export const RESULT_BANDS = ["0", "1-5", "6+"] as const;
export type ResultBand = (typeof RESULT_BANDS)[number];

export function bandResultCount(count: number): ResultBand {
  const n = Math.max(0, Math.trunc(Number(count) || 0));
  return n === 0 ? "0" : n <= 5 ? "1-5" : "6+";
}

/** An at sign in any of its forms: `@`, full-width `＠` (U+FF20), small `﹫` (U+FE6B). */
const AT_SIGN = /[@＠﹫]/;
/** Six or more digits, any script's, allowing one space, dot or hyphen between each. */
const DIGIT_RUN = /\p{Nd}(?:[ .\-]?\p{Nd}){5,}/u;

/**
 * Whether the words may be recorded at all: not if they contain an at sign
 * (an email address or handle) or six or more digits in a row, allowing one
 * space, dot or hyphen between each (a student, phone or card number, written
 * `0412 345 678` or `12.34.56` as readily as run together).
 *
 * The words are checked after NFKC normalisation (so full-width and other
 * compatibility forms of digits and at signs count), with control characters
 * turned to spaces and every run of whitespace taken as one space (so a tab or
 * a double space cannot split a number in two). They are checked before any
 * cut, so a cut cannot hide a run.
 *
 * This is the first filter, not the only one. The store checks what it
 * receives with its own rule and is the backstop: it may drop words this lets
 * through. Do not read this as a promise that the two always agree.
 */
export function searchTextRecordable(query: string): boolean {
  if (AT_SIGN.test(query)) return false;
  const seen = query.normalize("NFKC").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ");
  return !AT_SIGN.test(seen) && !DIGIT_RUN.test(seen);
}

/**
 * The words as the store accepts them: control characters (which it refuses)
 * become spaces, and the text is cut to 200 characters.
 */
export function capSearchText(query: string): string {
  return Array.from(query.replace(/[\x00-\x1f\x7f]/g, " ")).slice(0, LIMITS.maxDetailTextChars).join("");
}

export function buildSearchedEvent(input: SearchedInput, uuid: () => string = randomUuid): SearchedEvent {
  const query = String(input.query ?? "");
  const event: SearchedEvent = {
    event_id: uuid(),
    occurred_at: new Date(input.occurredAt ?? Date.now()).toISOString(),
    verb: "searched",
    payload: {
      ...(searchTextRecordable(query) ? { query: capSearchText(query) } : {}),
      result_band: bandResultCount(input.resultCount),
    },
    contract_version: CONTRACT_VERSION,
  };
  if (typeof input.viewId === "string" && UUID.test(input.viewId)) event.view_id = input.viewId;
  return event;
}
