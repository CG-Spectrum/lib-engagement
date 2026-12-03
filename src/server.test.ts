import { describe, expect, it } from "vitest";
import { UUID } from "./contract";
import { RESULT_BANDS, bandResultCount, buildSearchedEvent, capSearchText, forwardEvents, searchTextRecordable } from "./server";
import { VIEW } from "./testing";

describe("buildSearchedEvent (for a service, never the browser)", () => {
  it("carries the words and a banded result count, and nothing else about them", () => {
    const e = buildSearchedEvent({ query: "how do I rig a quadruped", resultCount: 7, viewId: VIEW, occurredAt: Date.UTC(2026, 11, 2) });
    expect(e).toEqual({
      event_id: e.event_id, occurred_at: "2026-12-02T00:00:00.000Z", verb: "searched", view_id: VIEW,
      payload: { query: "how do I rig a quadruped", result_band: "6+" }, contract_version: "1.0",
    });
    expect(e.event_id).toMatch(UUID);
    expect("query_length" in e.payload).toBe(false);
    expect("result_count" in e.payload).toBe(false);
  });

  it("bands the result count into exactly three bands", () => {
    expect(RESULT_BANDS).toEqual(["0", "1-5", "6+"]);
    const cases: [number, string][] = [
      [0, "0"], [1, "1-5"], [5, "1-5"], [5.9, "1-5"], [6, "6+"], [7, "6+"], [1_000_000, "6+"],
      [-3, "0"], [Number.NaN, "0"], [Number.POSITIVE_INFINITY, "6+"],
    ];
    for (const [n, band] of cases) {
      expect(bandResultCount(n)).toBe(band);
      expect(buildSearchedEvent({ query: "uv unwrap", resultCount: n }).payload.result_band).toBe(band);
    }
    expect(bandResultCount("12" as never)).toBe("6+");
  });

  it("cuts the words to 200 characters, and says nothing of their length", () => {
    const e = buildSearchedEvent({ query: "é".repeat(450), resultCount: 0 });
    expect(Array.from(e.payload.query!)).toHaveLength(200);
    expect(Object.keys(e.payload).sort()).toEqual(["query", "result_band"]);
    expect("view_id" in e).toBe(false);
  });

  it("does not record words with an @ or a run of six or more digits, but still records the search", () => {
    const dropped = [
      "jane.smith@example.com", "@mentor", "email me at x@y", "full width ＠ sign",
      "student 123456", "0412345678", "id12345678x", "card 4111111111111111", "٠١٢٣٤٥ arabic-indic digits",
      `${"a".repeat(198)}1234567`, // the run is past the cut: dropped all the same
      // one space, dot or hyphen between digits still makes a run
      "call 0412 345 678", "dob 12.34.56", "12-34-56", "1920 1080",
      // a whitespace run, a tab or a control character is taken as one space
      "12  34  56", "123\t456", "123\u0000456", "123\n456",
      // NFKC forms: full-width digits, and the small at sign
      "full width １２３４５６", "small ﹫ sign", "mixed １２3 4５6",
    ];
    for (const query of dropped) {
      expect(searchTextRecordable(query)).toBe(false);
      const e = buildSearchedEvent({ query, resultCount: 3 });
      expect(e.payload).toEqual({ result_band: "1-5" });
      expect(JSON.stringify(e)).not.toContain(query.slice(0, 8));
    }
    const kept = ["maya 2025 rigging", "12345 polygons", "frame 00012 to 99999", "c4d r21", "123 / 456", "123, 456", "12345 x 6"];
    for (const query of kept) {
      expect(searchTextRecordable(query)).toBe(true);
      expect(buildSearchedEvent({ query, resultCount: 0 }).payload.query).toBe(capSearchText(query));
    }
  });

  it("does not split a character in two at the cut", () => {
    expect(capSearchText("😀".repeat(250))).toBe("😀".repeat(200));
  });

  it("replaces the control characters the store refuses", () => {
    expect(capSearchText("a\tb\nc\u0000d\u007fe")).toBe("a b c d e");
  });

  it("never carries a person, whatever is passed", () => {
    const e = buildSearchedEvent({ query: "x", resultCount: 1, person_id: "p1", email: "a@b.c", viewId: "not-a-uuid" } as never);
    expect(JSON.stringify(e)).not.toMatch(/person|email|p1|not-a-uuid/);
  });
});

describe("forwardEvents (the app's route, after its own session checks)", () => {
  const ENDPOINT = "https://records.example/api/engagement/events";
  const BODY = '{"events":[{"event_id":"a","verb":"viewed"}],  "person_id":"p1"}'; // odd spacing on purpose

  function setup(upstream: Response | Error = new Response('{"accepted":1,"duplicate":0,"inactive":0,"rejected":{}}', { status: 200 })) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (upstream instanceof Error) throw upstream;
      return upstream;
    }) as unknown as typeof fetch;
    return { calls, options: { endpoint: ENDPOINT, getToken: () => "server.held-token", allowedOrigin: "https://portal.example", fetch: fakeFetch } };
  }
  const browserRequest = (body: string = BODY, headers: Record<string, string> = {}) => new Request("https://portal.example/api/engagement", {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: "cgsi.session=secret-cookie", authorization: "Bearer from-the-browser",
      "x-forwarded-for": "203.0.113.9", "user-agent": "Browser/1", referer: "https://portal.example/lesson/1",
      "x-person-id": "p1", origin: "https://portal.example", ...headers,
    },
  });

  it("forwards the body unchanged with the server-held token", async () => {
    const { calls, options } = setup();
    const response = await forwardEvents(browserRequest(), options);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ENDPOINT);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBe(BODY); // byte for byte
    expect(calls[0]!.init.redirect).toBe("error");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: 1, duplicate: 0, inactive: 0, rejected: {} });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("never forwards a header the browser supplied", async () => {
    const { calls, options } = setup();
    await forwardEvents(browserRequest(), options);
    expect(calls[0]!.init.headers).toEqual({ authorization: "Bearer server.held-token", "content-type": "application/json" });
    const sent = JSON.stringify(calls[0]!.init.headers);
    for (const part of ["secret-cookie", "from-the-browser", "203.0.113.9", "Browser/1", "lesson/1", "x-person-id"]) expect(sent).not.toContain(part);
  });

  it("refuses a request that is not from the app's own pages, and forwards nothing", async () => {
    const cases: [string, Record<string, string>, number][] = [
      ["another site", { "sec-fetch-site": "cross-site", origin: "https://evil.example" }, 403],
      ["another subdomain of the same domain", { "sec-fetch-site": "same-site", origin: "https://blog.example" }, 403],
      ["typed into the address bar or a tool", { "sec-fetch-site": "none" }, 403],
      ["a form post carrying JSON as text/plain", { "content-type": "text/plain" }, 415],
      ["a form post", { "content-type": "application/x-www-form-urlencoded" }, 415],
      ["a multipart post", { "content-type": "multipart/form-data; boundary=x" }, 415],
    ];
    for (const [what, headers, status] of cases) {
      const { calls, options } = setup();
      const response = await forwardEvents(browserRequest(BODY, headers), options);
      expect([what, response.status]).toEqual([what, status]);
      expect(await response.text()).toBe("");
      expect(calls).toHaveLength(0);
    }
    // No Sec-Fetch-Site at all, and no content type at all.
    for (const drop of ["sec-fetch-site", "content-type"]) {
      const { calls, options } = setup();
      const request = browserRequest();
      request.headers.delete(drop);
      if (drop === "sec-fetch-site") request.headers.delete("origin"); // neither header
      expect((await forwardEvents(request, options)).status).toBe(drop === "sec-fetch-site" ? 403 : 415);
      expect(calls).toHaveLength(0);
    }
  });

  describe("a browser that sends no Sec-Fetch-Site", () => {
    const old = (headers: Record<string, string>) => {
      const request = browserRequest(BODY, headers);
      request.headers.delete("sec-fetch-site");
      if (!("origin" in headers)) request.headers.delete("origin");
      return request;
    };

    it("is accepted when its Origin is exactly the app's own", async () => {
      const { calls, options } = setup();
      expect((await forwardEvents(old({ origin: "https://portal.example" }), options)).status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    it("is refused with another origin, or with none", async () => {
      for (const origin of ["https://blog.example", "https://evil.portal.example", "https://portal.example.evil.test", "http://portal.example",
        "https://portal.example:8443", "https://PORTAL.example", "https://portal.example/", "null", undefined]) {
        const { calls, options } = setup();
        const response = await forwardEvents(old(origin === undefined ? {} : { origin }), options);
        expect([origin, response.status]).toEqual([origin, 403]);
        expect(calls).toHaveLength(0);
      }
    });

    it("compares Origin with allowedOrigin only, never with the request's own address", async () => {
      const a = setup();
      expect((await forwardEvents(old({ origin: "https://portal.cgsi.example" }), { ...a.options, allowedOrigin: "https://portal.cgsi.example" })).status).toBe(200);
      const b = setup();
      expect((await forwardEvents(old({ origin: "https://portal.example" }), { ...b.options, allowedOrigin: "https://portal.cgsi.example" })).status).toBe(403);
      expect(b.calls).toHaveLength(0);
    });

    it("accepts a genuine request behind a proxy that ends HTTPS before the app", async () => {
      const { calls, options } = setup();
      const behindProxy = new Request("http://10.0.0.7:3000/api/engagement", {
        method: "POST", body: BODY, headers: { "content-type": "application/json", origin: "https://portal.example" },
      });
      expect((await forwardEvents(behindProxy, options)).status).toBe(200);
      expect(calls).toHaveLength(1);
    });
  });

  it("throws a setup error when allowedOrigin is missing or not a bare origin, on every request", async () => {
    for (const bad of [undefined, null, "", 42, "portal.example", "https://portal.example/", "https://portal.example/api",
      "https://PORTAL.example", "https://portal.example:443", "ftp://portal.example", "null", "https://user@portal.example"]) {
      const { calls, options } = setup();
      const call = forwardEvents(browserRequest(), { ...options, allowedOrigin: bad as never });
      await expect(call, String(bad)).rejects.toThrow(TypeError);
      await expect(forwardEvents(browserRequest(), { ...options, allowedOrigin: bad as never })).rejects.toThrow(/allowedOrigin is required/);
      expect(calls).toHaveLength(0);
    }
    const { options } = setup();
    const { allowedOrigin: _dropped, ...withoutOrigin } = options;
    // @ts-expect-error allowedOrigin is required by the type too
    await expect(forwardEvents(browserRequest(), withoutOrigin)).rejects.toThrow(/allowedOrigin is required/);
    for (const good of ["https://portal.example", "http://localhost:3000", "https://portal.example:8443"]) {
      expect((await forwardEvents(browserRequest(BODY, { origin: good }), { ...setup().options, allowedOrigin: good })).status).toBe(200);
    }
  });

  it("refuses a present Sec-Fetch-Site other than same-origin, even with a matching Origin", async () => {
    for (const site of ["same-site", "cross-site", "none", ""]) {
      const { calls, options } = setup();
      const response = await forwardEvents(browserRequest(BODY, { "sec-fetch-site": site, origin: "https://portal.example" }), { ...options, allowedOrigin: "https://portal.example" });
      expect([site, response.status]).toEqual([site, 403]);
      expect(calls).toHaveLength(0);
    }
  });

  it("accepts what the emitter sends: fetch, and a beacon's Blob", async () => {
    const { calls, options } = setup();
    expect((await forwardEvents(browserRequest(BODY, { "content-type": "application/json; charset=utf-8" }), options)).status).toBe(200);
    const beacon = new Request("https://portal.example/api/engagement", {
      method: "POST", body: new Blob([BODY], { type: "application/json" }), headers: { "sec-fetch-site": "same-origin" },
    });
    expect(beacon.headers.get("content-type")).toBe("application/json"); // set by the Blob's type, as sendBeacon does
    expect((await forwardEvents(beacon, options)).status).toBe(200);
    expect(calls.map((c) => c.init.body)).toEqual([BODY, BODY]);
  });

  it("passes the status and Retry-After back", async () => {
    const busy = setup(new Response('{"error":"unavailable"}', { status: 503, headers: { "retry-after": "30", "set-cookie": "x=1", "x-internal": "y" } }));
    const response = await forwardEvents(browserRequest(), busy.options);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.json()).toEqual({ error: "unavailable" });
    expect([...response.headers.keys()].sort()).toEqual(["cache-control", "content-type", "retry-after"]); // nothing else comes back

    for (const [status, body] of [[404, '{"linked":false}'], [413, '{"error":"batch_too_large"}'], [400, '{"error":"bad_body"}'], [403, ""]] as const) {
      const { options } = setup(new Response(body || null, { status }));
      const r = await forwardEvents(browserRequest(), options);
      expect(r.status).toBe(status);
      expect(await r.text()).toBe(body);
    }
  });

  it("refuses an oversized body without calling the endpoint", async () => {
    const big = setup();
    const response = await forwardEvents(browserRequest("x".repeat(256 * 1024 + 1)), big.options);
    expect(response.status).toBe(413);
    expect(big.calls).toHaveLength(0);

    const declared = setup();
    expect((await forwardEvents(browserRequest(BODY, { "content-length": "9999999" }), declared.options)).status).toBe(413);
    expect(declared.calls).toHaveLength(0);

    const small = setup();
    expect((await forwardEvents(browserRequest("é".repeat(60)), { ...small.options, maxBodyBytes: 100 })).status).toBe(413); // bytes, not characters
    expect(small.calls).toHaveLength(0);
  });

  it("answers 401 and calls nothing when the server holds no token", async () => {
    for (const getToken of [() => null, () => "", () => "has space", async () => undefined, () => { throw new Error("no session"); }]) {
      const { calls, options } = setup();
      const response = await forwardEvents(browserRequest(), { ...options, getToken });
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
      expect(calls).toHaveLength(0);
    }
  });

  describe("when the endpoint refuses the server's token", () => {
    function refusing(answers: number[]) {
      const calls: string[] = [];
      const asked: boolean[] = [];
      const errors: unknown[] = [];
      const fakeFetch = (async (_url: string, init: RequestInit) => {
        calls.push((init.headers as Record<string, string>).authorization!);
        const status = answers.shift() ?? 200;
        return new Response(status === 200 ? '{"accepted":1,"duplicate":0,"inactive":0,"rejected":{}}' : null, { status });
      }) as unknown as typeof fetch;
      const options = {
        endpoint: ENDPOINT, allowedOrigin: "https://portal.example", fetch: fakeFetch, onError: (e: unknown) => errors.push(e),
        getToken: ({ fresh }: { fresh: boolean }) => { asked.push(fresh); return fresh ? "fresh-token" : "old-token"; },
      };
      return { calls, asked, errors, options };
    }

    it("asks for a fresh token and tries once more", async () => {
      const { calls, asked, errors, options } = refusing([401, 200]);
      const response = await forwardEvents(browserRequest(), options);
      expect(response.status).toBe(200);
      expect(asked).toEqual([false, true]);
      expect(calls).toEqual(["Bearer old-token", "Bearer fresh-token"]);
      expect(errors).toEqual([]);
    });

    it("answers 503 with Retry-After 300 and a code when it is refused again, and tells the app", async () => {
      const { calls, errors, options } = refusing([401, 401, 200]);
      const response = await forwardEvents(browserRequest(), options);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("300");
      expect(await response.json()).toEqual({ error: "upstream_unauthorised" });
      expect(calls).toHaveLength(2); // once more, not for ever
      expect(errors).toEqual([{ code: "upstream_unauthorised", status: 401 }]);
    });

    it("does not retry when the app has no fresh token to give, and survives a hook that throws", async () => {
      const { calls, options } = refusing([401]);
      const response = await forwardEvents(browserRequest(), {
        ...options, getToken: ({ fresh }) => (fresh ? null : "old-token"), onError: () => { throw new Error("logger down"); },
      });
      expect(response.status).toBe(503);
      expect(calls).toHaveLength(1);
    });
  });

  it("answers 503 when the endpoint cannot be reached, 405 for anything but POST, 400 for an empty body", async () => {
    const errors: unknown[] = [];
    expect((await forwardEvents(browserRequest(), { ...setup(new TypeError("down")).options, onError: (e) => errors.push(e) })).status).toBe(503);
    expect(errors).toEqual([{ code: "unavailable" }]);
    const { calls, options } = setup();
    expect((await forwardEvents(new Request("https://portal.example/api/engagement", { headers: { "sec-fetch-site": "same-origin" } }), options)).status).toBe(405);
    expect((await forwardEvents(browserRequest(""), options)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
