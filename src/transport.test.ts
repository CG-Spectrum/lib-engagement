import { describe, expect, it } from "vitest";
import { createTransport, isSameOriginPath } from "./transport";
import { event } from "./testing";

const PATH = "/api/engagement";
const json = (status: number, body?: unknown, headers?: Record<string, string>) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

function setup(answers: (Response | Error)[] = [], beacon: ((url: string, data: Blob) => boolean) | null = null) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers.shift() ?? json(200, { accepted: 1, duplicate: 0, inactive: 0, rejected: {} });
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { calls, send: createTransport({ path: PATH, fetch: fakeFetch, sendBeacon: beacon }) };
}

describe("transport", () => {
  it("posts { events } to the app's own path with its cookie and no Authorization header", async () => {
    const { calls, send } = setup([json(200, { accepted: 1, duplicate: 1, inactive: 3, rejected: { bad_payload: 2 } })]);
    const events = [event("viewed", 1)];
    const result = await send(events, { keepalive: false });
    expect(result).toEqual({ kind: "ok", accepted: 1, duplicate: 1, inactive: 3, rejected: { bad_payload: 2 } });
    expect(calls[0]!.url).toBe(PATH);
    const init = calls[0]!.init;
    expect(init.method).toBe("POST");
    expect(init.mode).toBe("same-origin");
    expect(init.credentials).toBe("same-origin");
    expect(init.keepalive).toBe(false);
    expect(init.headers).toEqual({ "content-type": "application/json" }); // what the app's route requires
    expect(JSON.parse(init.body as string)).toEqual({ events });
  });

  it("refuses any address that is not a path on its own origin", () => {
    for (const path of ["https://records.example/x", "http://localhost/x", "//records.example/x", "/\\evil.example", "relative", "", "/a b", null, 3]) {
      expect(isSameOriginPath(path)).toBe(false);
      expect(() => createTransport({ path: path as never })).toThrow();
    }
    expect(isSameOriginPath("/api/engagement")).toBe(true);
  });

  it("reads each answer the app can give", async () => {
    const cases: [Response | Error, unknown][] = [
      [json(400, { error: "bad_body" }), { kind: "drop", reason: "bad_body" }],
      [json(401), { kind: "halt", reason: "session_ended" }],
      [json(403), { kind: "halt", reason: "not_allowed" }],
      [json(404), { kind: "halt", reason: "endpoint_off" }],
      [json(404, { linked: false }), { kind: "halt", reason: "not_recorded" }],
      [json(413, { error: "batch_too_large" }), { kind: "too_large" }],
      [json(429), { kind: "retry", reason: "http_429" }],
      [json(503, { error: "upstream_unauthorised" }, { "retry-after": "300" }), { kind: "retry", reason: "upstream_unauthorised", retryAfterMs: 300_000 }],
      [json(502, { error: "bad_gateway" }), { kind: "retry", reason: "http_502" }],
      [json(503, { error: "unavailable" }), { kind: "retry", reason: "http_503" }],
      [json(405), { kind: "drop", reason: "http_405" }],
      [new TypeError("failed to fetch"), { kind: "retry", reason: "network" }],
    ];
    for (const [answer, expected] of cases) {
      const { send } = setup([answer]);
      expect(await send([event("viewed", 1)], { keepalive: false })).toEqual(expected);
    }
  });

  it("reads Retry-After as seconds or as a date", async () => {
    const busy = (value: string, status = 503) => json(status, undefined, { "retry-after": value });
    const one = [event("viewed", 1)];
    expect(await setup([busy("120")]).send(one, { keepalive: false })).toEqual({ kind: "retry", reason: "http_503", retryAfterMs: 120_000 });
    const b = await setup([busy(new Date(Date.now() + 90_000).toUTCString())]).send(one, { keepalive: false });
    expect(b.kind === "retry" && b.retryAfterMs! > 85_000 && b.retryAfterMs! <= 90_000).toBe(true);
    expect(await setup([busy("soon")]).send(one, { keepalive: false })).toEqual({ kind: "retry", reason: "http_503" });
    expect(await setup([busy("5", 429)]).send(one, { keepalive: false })).toEqual({ kind: "retry", reason: "http_429", retryAfterMs: 5000 });
  });

  it("a closing page sends by beacon, to the same path, at once", async () => {
    const beacons: { url: string; data: Blob }[] = [];
    const { calls, send } = setup([], (url, data) => { beacons.push({ url, data }); return true; });
    const events = [event("left", 2)];
    const pending = send(events, { keepalive: true });
    expect(beacons).toHaveLength(1); // already handed to the browser, before any await
    expect(beacons[0]!.url).toBe(PATH);
    expect(beacons[0]!.data.type).toBe("application/json");
    expect(JSON.parse(await beacons[0]!.data.text())).toEqual({ events });
    expect(await pending).toEqual({ kind: "ok", accepted: 0, duplicate: 0, inactive: 0, rejected: {} });
    expect(calls).toHaveLength(0);
  });

  it("does not use a beacon for an ordinary send", async () => {
    const { calls, send } = setup([], () => { throw new Error("beacon used"); });
    await send([event("viewed", 1)], { keepalive: false });
    expect(calls).toHaveLength(1);
  });

  it("falls back to fetch with keepalive when the beacon is refused, throws or is missing", async () => {
    for (const beacon of [() => false, () => { throw new Error("blocked"); }, null]) {
      const { calls, send } = setup([], beacon);
      const result = await send([event("left", 2)], { keepalive: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init.keepalive).toBe(true);
      expect(calls[0]!.url).toBe(PATH);
      expect(result.kind).toBe("ok");
    }
  });
});
