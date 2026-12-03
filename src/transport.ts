// Sends a batch to the host app's own server and reads its answer.
//
//   POST <path>            same origin, the app's own session cookie
//   { "events": [ ... ] }
//
// ⛔ The browser talks only to its own app. There is no Authorization header
// and no token in page script: the app's server holds the token and forwards
// the batch (see ./server).
// ⛔ `mode: "same-origin"`: the request fails rather than leave the app's
// origin, whatever `path` holds.
//
// A page that is hiding or closing uses `navigator.sendBeacon`, which the
// browser delivers after the page has gone. A beacon gives no answer, so a
// batch sent that way is counted as sent and cannot be retried. Where there is
// no beacon, or the browser will not queue it, `fetch` with `keepalive` is
// used instead.
import type { WireEvent } from "./contract";
import type { Send, SendResult } from "./queue";

export interface TransportOptions {
  /** A path on the app's own origin, for example `/api/engagement`. */
  path: string;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Defaults to `navigator.sendBeacon`. Pass null to never use a beacon. */
  sendBeacon?: ((url: string, data: Blob) => boolean) | null;
}

/** True for a path on this origin: one leading slash, no scheme, no host. */
export const isSameOriginPath = (path: unknown): path is string =>
  typeof path === "string" && /^\/(?![/\\])/.test(path) && !/[\s\\]/.test(path);

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

async function readOk(response: Response, sent: number): Promise<SendResult> {
  try {
    const body = (await response.json()) as { accepted?: unknown; duplicate?: unknown; inactive?: unknown; rejected?: unknown };
    const n = (v: unknown): number => (isCount(v) ? v : 0);
    const rejected: Record<string, number> = {};
    if (typeof body.rejected === "object" && body.rejected !== null) {
      for (const [reason, count] of Object.entries(body.rejected)) if (isCount(count)) rejected[reason] = count;
    }
    return { kind: "ok", accepted: n(body.accepted), duplicate: n(body.duplicate), inactive: n(body.inactive), rejected };
  } catch {
    // A 200 we cannot read is still a 200: the events were taken.
    return { kind: "ok", accepted: sent, duplicate: 0, inactive: 0, rejected: {} };
  }
}

/** `Retry-After`, as seconds or as a date, in milliseconds. */
function retryAfter(response: Response): { retryAfterMs?: number } {
  const raw = response.headers?.get("retry-after")?.trim();
  if (!raw) return {};
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? { retryAfterMs: ms } : {};
}

async function read(response: Response, sent: number): Promise<SendResult> {
  const status = response.status;
  if (status === 200) return readOk(response, sent);
  // The app's own session has ended. Nothing more is sent from this page.
  if (status === 401) return { kind: "halt", reason: "session_ended" };
  // The app will not take events from this viewer: not a student, a staff preview.
  if (status === 403) return { kind: "halt", reason: "not_allowed" };
  if (status === 404) {
    // `{ linked: false }`: signed in, but not a student we record. No such
    // body: the route or the endpoint behind it is switched off.
    let linked: unknown;
    try {
      linked = ((await response.json()) as { linked?: unknown }).linked;
    } catch { /* no body */ }
    return { kind: "halt", reason: linked === false ? "not_recorded" : "endpoint_off" };
  }
  if (status === 413) return { kind: "too_large" };
  if (status === 429 || status >= 500) {
    // The app's server says the records endpoint refused ITS token. The queue
    // stops for the page after a few of these in a row; any other failure
    // keeps backing off.
    let code: unknown;
    try {
      code = ((await response.json()) as { error?: unknown }).error;
    } catch { /* no body */ }
    const reason = code === "upstream_unauthorised" ? "upstream_unauthorised" : `http_${status}`;
    return { kind: "retry", reason, ...retryAfter(response) };
  }
  return { kind: "drop", reason: status === 400 ? "bad_body" : `http_${status}` };
}

export function createTransport(options: TransportOptions): Send {
  const { path } = options;
  if (!isSameOriginPath(path)) throw new Error("@cgsi/engagement: `path` must be a path on the app's own origin, such as /api/engagement");

  function beacon(body: string): boolean {
    const nav = (globalThis as { navigator?: { sendBeacon?: (url: string, data: Blob) => boolean } }).navigator;
    const send = options.sendBeacon === undefined ? nav?.sendBeacon?.bind(nav) : options.sendBeacon;
    if (!send) return false;
    try {
      return send(path, new Blob([body], { type: "application/json" }));
    } catch {
      return false;
    }
  }

  return async (events: WireEvent[], { keepalive }) => {
    const body = JSON.stringify({ events });
    // No await before this point: a closing page only gets to run what starts straight away.
    if (keepalive && beacon(body)) return { kind: "ok", accepted: 0, duplicate: 0, inactive: 0, rejected: {} };
    try {
      const response = await (options.fetch ?? globalThis.fetch)(path, {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        keepalive,
        headers: { "content-type": "application/json" },
        body,
      });
      return await read(response, events.length);
    } catch {
      return { kind: "retry", reason: "network" };
    }
  };
}
