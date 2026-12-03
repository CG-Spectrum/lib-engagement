import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UUID, isVerb, type WireEvent } from "./contract";
import { createEmitter, privacySignalSet, type EmitterOptions } from "./emitter";
import { fakeSend } from "./testing";
import type { PlayerEvent, PlayerSource } from "./video";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const S = 1000;
const lesson = { kind: "lesson", ref: "10000000-0000-4000-8000-000000000001", version: "v3" } as const;

function setup(extra: Partial<EmitterOptions> = {}) {
  const { send, calls } = fakeSend();
  const emitter = createEmitter({ path: "/api/engagement", surface: "lessons", send, ...extra });
  const sent = (): WireEvent[] => calls.flatMap((c) => c.events);
  return { emitter, calls, sent };
}

function fakePlayer(): PlayerSource & { fire(event: PlayerEvent): void; listeners: number } {
  const listeners = new Set<(event: PlayerEvent) => void>();
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    fire(event) { listeners.forEach((l) => l(event)); },
    get listeners() { return listeners.size; },
  };
}

describe("a lesson view, end to end", () => {
  it("has no way to send a search: only a service may record one", () => {
    const { emitter } = setup();
    expect("searched" in emitter).toBe(false);
    expect(isVerb("searched")).toBe(false);
  });

  it("ties every event to the view and to the right object", async () => {
    const { emitter, sent, calls } = setup();
    const viewId = emitter.startView(lesson)!;
    expect(viewId).toMatch(UUID);
    emitter.noteInput();
    emitter.reached("20000000-0000-4000-8000-000000000001", "v2");
    emitter.reached("20000000-0000-4000-8000-000000000001", "v2");
    emitter.blockCompleted("20000000-0000-4000-8000-000000000001", "seen", "v2");
    emitter.interacted("20000000-0000-4000-8000-000000000001", "quiz_answer", "v2");
    emitter.openedLink("https://docs.example.com/guide/rigging?utm=x&token=secret#part");
    await vi.advanceTimersByTimeAsync(15 * S);
    emitter.endView();
    await emitter.flush();

    const events = sent();
    expect(events.map((e) => e.verb)).toEqual(["viewed", "reached", "block_completed", "interacted", "opened_link", "active", "left"]);
    expect(new Set(events.map((e) => e.view_id))).toEqual(new Set([viewId]));
    expect(new Set(events.map((e) => e.event_id)).size).toBe(events.length);
    const by = (verb: string) => events.find((e) => e.verb === verb)!;
    expect(by("viewed")).toMatchObject({ object_kind: "lesson", object_ref: "10000000-0000-4000-8000-000000000001", object_version: "v3", payload: {}, contract_version: "1.0" });
    expect(by("reached")).toMatchObject({ object_kind: "block", object_ref: "20000000-0000-4000-8000-000000000001", object_version: "v2", payload: { block_id: "20000000-0000-4000-8000-000000000001" } });
    expect(by("block_completed").payload).toEqual({ block_id: "20000000-0000-4000-8000-000000000001", how: "seen" });
    expect(by("opened_link").payload).toEqual({ host: "docs.example.com", path: "/guide" }); // first segment only
    expect(by("active")).toMatchObject({ object_kind: "lesson", object_ref: "10000000-0000-4000-8000-000000000001", payload: { input: true, scrolled: false, playing: false } });
    expect(by("left").payload).toEqual({ seconds_visible: 15 });
    // The body is events only: no surface, no person.
    expect(JSON.stringify(calls)).not.toMatch(/surface|person|lessons"/);
  });

  it("drops and counts an event that arrives with no view open", async () => {
    const { emitter, sent } = setup();
    emitter.reached("20000000-0000-4000-8000-000000000001");
    emitter.openedLink("https://example.com/a");
    await emitter.flush();
    expect(sent()).toEqual([]);
    expect(emitter.stats().invalid).toEqual({ no_view: 2 });
  });

  it("a new view lets a block be reached again and names the view before as referrer", async () => {
    const { emitter, sent } = setup();
    const a = emitter.startView(lesson)!;
    emitter.reached("20000000-0000-4000-8000-000000000001");
    const b = emitter.startView({ kind: "lesson", ref: "10000000-0000-4000-8000-000000000002" })!;
    emitter.reached("20000000-0000-4000-8000-000000000001");
    await emitter.flush();
    expect(sent().map((e) => [e.verb, e.view_id === a ? "a" : "b"])).toEqual([["viewed", "a"], ["reached", "a"], ["left", "a"], ["viewed", "b"], ["reached", "b"]]);
    expect(sent()[3]!.payload).toEqual({ referrer_view_id: a });
    expect(b).not.toBe(a);
  });

  it("page hide ends the view and sends with keepalive; a restored page starts a new view of the same object", async () => {
    const { emitter, calls, sent } = setup();
    const a = emitter.startView(lesson)!;
    await emitter.flush();
    emitter.pageHide();
    expect(calls.at(-1)).toMatchObject({ keepalive: true });
    expect(calls.at(-1)!.events.map((e) => e.verb)).toEqual(["left"]);
    const b = emitter.resumeView()!;
    await emitter.flush();
    expect(b).not.toBe(a);
    expect(sent().at(-1)).toMatchObject({ verb: "viewed", view_id: b, object_ref: "10000000-0000-4000-8000-000000000001", payload: { referrer_view_id: a } });
  });

  it("a hidden tab sends what is waiting with keepalive and stops heartbeats", async () => {
    const { emitter, calls } = setup();
    emitter.startView(lesson);
    emitter.noteInput();
    emitter.setVisible(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keepalive).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60 * S);
    expect(calls.flatMap((c) => c.events).filter((e) => e.verb === "active")).toEqual([]);
  });
});

describe("opened links", () => {
  async function links(urls: string[]) {
    // Fixed ids: a random id can contain a fragment this test forbids ("6140", "abc123").
    let n = 0;
    const { emitter, sent } = setup({ uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` });
    emitter.startView(lesson);
    for (const url of urls) emitter.openedLink(url);
    await emitter.flush();
    return { wire: JSON.stringify(sent()), payloads: sent().filter((e) => e.verb === "opened_link").map((e) => e.payload), emitter };
  }

  for (const url of [
    "mailto:student@example.com?subject=help", "tel:+61400000000", "sms:+61400000000", "data:text/html,<p>secret</p>",
    "javascript:alert(document.cookie)", "blob:https://example.com/3f1c9a", "file:///Users/someone/notes.txt",
    "zoommtg://zoom.us/join?confno=123&pwd=secret", "ftp://files.example.com/a", "/relative/path", "not a link", "",
  ]) {
    it(`sends nothing for ${url.split(":")[0] || "an empty link"}`, async () => {
      const { payloads, wire } = await links([url]);
      expect(payloads).toEqual([]);
      for (const part of ["student@", "61400000000", "secret", "cookie", "3f1c9a", "someone", "confno"]) expect(wire).not.toContain(part);
    });
  }

  it("sends the host name, and the first path segment only when it is plainly a word", async () => {
    const { payloads, wire } = await links([
      "https://accounts.example.com/reset/eyJhbGciOiJIUzI1NiJ9.token-in-path/confirm?code=q-secret#frag-secret",
      "http://example.org",
      "https://user:pass-secret@docs.example.com:8443/guide/rigging/",
      "HTTPS://Example.COM/A%20b/c",
      "https://example.com/eyJhbGciOiJIUzI1NiJ9",
      "https://example.com/reset-abc123def456",
      "https://wa.me/61400000000",
      "https://example.com/a-very-long-word-that-goes-on-past-the-limit",
      "https://example.com/Getting-Started?x=1",
      "https://xn--bcher-kva.example/caf%C3%A9",
    ]);
    expect(payloads).toEqual([
      { host: "accounts.example.com", path: "/reset" },
      { host: "example.org", path: "/" },
      { host: "docs.example.com", path: "/guide" },
      { host: "example.com", path: "/" },
      { host: "example.com", path: "/" },
      { host: "example.com", path: "/" },
      { host: "wa.me", path: "/" },
      { host: "example.com", path: "/" },
      { host: "example.com", path: "/Getting-Started" },
      { host: "xn--bcher-kva.example", path: "/" },
    ]);
    for (const part of ["eyJ", "token-in-path", "confirm", "q-secret", "frag-secret", "pass-secret", "user", "rigging", "8443", "abc123", "6140", "%"]) {
      expect(wire).not.toContain(part);
    }
    for (const p of payloads) {
      expect(p.host).toMatch(/^[a-z0-9.-]+$/);
      expect(p.path).toMatch(/^\/[A-Za-z-]{0,32}$/);
    }
  });

  it("sends nothing for a host that is an address in brackets", async () => {
    const { payloads, emitter } = await links(["http://[2001:db8::1]/admin"]);
    expect(payloads).toEqual([]);
    expect(emitter.stats().invalid).toEqual({ bad_link: 1 });
  });

  // The URL parser accepts every one of these; the store's host rule refuses
  // them as bad_payload. The emitter refuses them first, label by label.
  const label63 = "a".repeat(63);
  const label64 = "a".repeat(64);
  for (const [name, url] of [
    ["an empty label (a..b)", "https://a..b/guide"],
    ["an empty label at the start", "https://.example.com/guide"],
    ["a trailing dot", "https://example.com./guide"],
    ["a label starting with a hyphen", "https://-docs.example.com/guide"],
    ["an inner label starting with a hyphen", "https://docs.-example.com/guide"],
    ["a label ending with a hyphen", "https://docs-.example.com/guide"],
    ["a last label ending with a hyphen", "https://docs.example-/guide"],
    ["a label of 64 characters", `https://${label64}.example.com/guide`],
    ["a last label of 64 characters", `https://docs.${label64}/guide`],
    ["a host over 253 characters", `https://${[label63, label63, label63, label63].join(".")}/guide`],
  ] as const) {
    it(`sends nothing, and counts bad_link, for ${name}`, async () => {
      const { payloads, emitter } = await links([url]);
      expect(payloads).toEqual([]);
      expect(emitter.stats().invalid).toEqual({ bad_link: 1 });
    });
  }

  it("still sends a host at the store's limits: 63-character labels, 253 characters, inner hyphens, digits", async () => {
    const longest = [label63, label63, label63, "a".repeat(61)].join("."); // 253 characters
    expect(longest).toHaveLength(253);
    const { payloads, emitter } = await links([
      `https://${label63}.example.com/guide`, `https://${longest}/guide`, "https://my--docs.example-1.com/guide", "http://192.0.2.1/guide", "https://a/guide",
    ]);
    expect(payloads.map((p) => p.host)).toEqual([`${label63}.example.com`, longest, "my--docs.example-1.com", "192.0.2.1", "a"]);
    expect(emitter.stats().invalid).toEqual({});
  });
});

describe("ids", () => {
  it("drops and counts a block id or a lesson id that is not a UUID", async () => {
    const { emitter, sent } = setup();
    emitter.startView({ kind: "lesson", ref: "lesson-one" }); // refused: the view opens but nothing can be sent for it
    emitter.startView(lesson);
    emitter.reached("intro-block");
    emitter.blockCompleted("intro-block", "seen");
    emitter.interacted("intro-block", "tab_opened");
    emitter.trackVideo(fakePlayer(), { ref: "vimeo-123" });
    await emitter.flush();
    expect(sent().map((e) => e.verb)).toEqual(["viewed"]);
    expect(JSON.stringify(sent())).not.toMatch(/intro-block|lesson-one|vimeo/);
    expect(emitter.stats().invalid).toEqual({ bad_object: 5 });
  });
});

describe("the two clocks", () => {
  it("stamps occurred_at from the wall clock and measures time visible with the monotonic one", async () => {
    // A laptop is closed for eight hours: the wall clock leaps, the monotonic clock does not.
    let wall = Date.UTC(2026, 11, 2, 9, 0, 0);
    let mono = 5000;
    const clock = {
      now: () => wall, mono: () => mono,
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as never),
    };
    const { emitter, sent } = setup({ clock });
    emitter.startView(lesson);
    wall += 20 * S; mono += 20 * S;
    wall += 8 * 60 * 60 * S; // asleep
    wall += 10 * S; mono += 10 * S;
    emitter.endView();
    await emitter.flush();
    const [viewed, left] = sent();
    expect(viewed!.occurred_at).toBe("2026-12-02T09:00:00.000Z");
    expect(left!.occurred_at).toBe("2026-12-02T17:00:30.000Z");
    expect(left!.payload).toEqual({ seconds_visible: 30 });
  });

  it("does not let a corrected system clock make old input look fresh, or fresh input look old", async () => {
    const { emitter, sent } = setup();
    emitter.startView(lesson);
    emitter.noteInput();
    vi.setSystemTime(Date.now() + 6 * 60 * 60 * S); // the wall clock is put forward; no time has passed
    await vi.advanceTimersByTimeAsync(15 * S);
    await emitter.flush();
    expect(sent().filter((e) => e.verb === "active")).toHaveLength(1);
  });
});

describe("heartbeats on the 30-second send", () => {
  it("go out in one call every 30 seconds, each still stamped with its own time", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 2, 9, 0, 40));
    const { emitter, calls } = setup();
    emitter.startView(lesson);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 8; i++) {
      emitter.noteInput();
      await vi.advanceTimersByTimeAsync(15 * S);
    }
    expect(calls).toHaveLength(4); // two minutes, four calls, not eight or twelve
    const beats = calls.flatMap((c) => c.events).filter((e) => e.verb === "active").map((e) => e.occurred_at.slice(11, 19));
    // The 09:00:55 heartbeat is sent after 09:01:00 and still says 09:00.
    expect(beats.slice(0, 3)).toEqual(["09:00:55", "09:01:10", "09:01:25"]);
  });
});

describe("video through the emitter", () => {
  async function watch(extra: Partial<EmitterOptions> = {}) {
    const ctx = setup(extra);
    const player = fakePlayer();
    ctx.emitter.startView(lesson);
    const handle = ctx.emitter.trackVideo(player, { ref: "30000000-0000-4000-8000-000000000009", version: "v1" });
    player.fire({ type: "play", position: 0 });
    let position = 0;
    const play = async (seconds: number) => {
      for (let i = 0; i < seconds * 4; i++) {
        await vi.advanceTimersByTimeAsync(250);
        position += 0.25;
        player.fire({ type: "time", position });
      }
    };
    return { ...ctx, player, handle, play };
  }

  it("records segments against the video and counts playing as activity", async () => {
    const { emitter, sent, player, play } = await watch();
    await play(20);
    player.fire({ type: "pause", position: 20 });
    await emitter.flush();
    const events = sent();
    expect(events.find((e) => e.verb === "video_segment")).toMatchObject({
      object_kind: "video", object_ref: "30000000-0000-4000-8000-000000000009", object_version: "v1", payload: { from: 0, to: 20, rate: 1 },
    });
    const beats = events.filter((e) => e.verb === "active");
    expect(beats).toHaveLength(1); // at 15 seconds, with no input at all
    expect(beats[0]).toMatchObject({ object_kind: "lesson", payload: { input: false, scrolled: false, playing: true } });
  });

  it("a tab hidden mid-play closes the segment and records nothing until it is visible again", async () => {
    const { emitter, sent, player, play } = await watch();
    await play(6);
    emitter.setVisible(false);
    await play(60);
    emitter.setVisible(true);
    await play(4);
    player.fire({ type: "pause", position: 70 });
    await emitter.flush();
    expect(sent().filter((e) => e.verb === "video_segment").map((e) => e.payload)).toEqual([
      { from: 0, to: 6, rate: 1 }, { from: 66, to: 70, rate: 1 },
    ]);
  });

  it("can be told to keep recording a video playing in a hidden tab", async () => {
    const { emitter, sent, player, play } = await watch({ recordHiddenPlayback: true });
    await play(6);
    emitter.setVisible(false);
    await play(10);
    player.fire({ type: "pause", position: 16 });
    await emitter.flush();
    expect(sent().filter((e) => e.verb === "video_segment").map((e) => e.payload)).toEqual([
      { from: 0, to: 6, rate: 1 }, { from: 6, to: 16, rate: 1 },
    ]);
    expect(sent().filter((e) => e.verb === "active")).toEqual([]); // active time still needs a visible tab
  });

  it("ending the view closes the open segment inside it; stopping lets go of the player", async () => {
    const { emitter, sent, player, handle, play } = await watch();
    await play(5);
    emitter.endView();
    await emitter.flush();
    expect(sent().slice(-2).map((e) => e.verb)).toEqual(["video_segment", "left"]);
    handle.stop();
    expect(player.listeners).toBe(0);
  });
});

describe("the off switches", () => {
  const signal = { doNotTrack: "1", globalPrivacyControl: true };

  async function expectSilent(extra: Partial<EmitterOptions>, reason: string) {
    const { emitter, calls } = setup(extra);
    expect(emitter.enabled).toBe(false);
    expect(emitter.offReason).toBe(reason);
    expect(emitter.startView(lesson)).toBeNull();
    emitter.noteInput();
    emitter.reached("20000000-0000-4000-8000-000000000001");
    emitter.blockCompleted("20000000-0000-4000-8000-000000000001", "seen");
    emitter.openedLink("https://example.com/a");
    const player = fakePlayer();
    emitter.trackVideo(player, { ref: "30000000-0000-4000-8000-000000000001" });
    expect(player.listeners).toBe(0);
    emitter.setVisible(false);
    emitter.pageHide();
    await emitter.flush();
    await vi.advanceTimersByTimeAsync(60 * 60 * S);
    emitter.stop();
    expect(calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(emitter.stats()).toMatchObject({ queued: 0, sent: 0 });
  }

  it("enabled: false", () => expectSilent({ enabled: false }, "disabled"));
  it("a staff preview", () => expectSilent({ staffPreview: true }, "staff_preview"));
  it("a privacy signal, when the host opts in", () => expectSilent({ honourPrivacySignals: true, navigator: signal }, "privacy_signal"));
  it("no secure random source", () => expectSilent({ uuid: () => { throw new Error("none"); } }, "no_random_source"));
  it("an unknown surface", () => expectSilent({ surface: "tiktok" as never }, "bad_options"));
  it("the surface for lessons framed inside another system, which no browser emitter may use", () => expectSilent({ surface: "cypher_lti" as never }, "bad_options"));

  it("a privacy signal is NOT honoured by default", () => {
    expect(setup({ navigator: signal }).emitter.enabled).toBe(true);
    expect(setup({ honourPrivacySignals: false, navigator: signal }).emitter.enabled).toBe(true);
    expect(setup({ honourPrivacySignals: true, navigator: { doNotTrack: "0" } }).emitter.enabled).toBe(true);
  });

  it("reads Do Not Track and Global Privacy Control", () => {
    expect(privacySignalSet({ doNotTrack: "1" })).toBe(true);
    expect(privacySignalSet({ globalPrivacyControl: true })).toBe(true);
    expect(privacySignalSet({ doNotTrack: "0", globalPrivacyControl: false })).toBe(false);
    expect(privacySignalSet({ doNotTrack: null })).toBe(false);
    expect(privacySignalSet(undefined)).toBe(false);
  });

  it("goes quiet for the page when the endpoint says this person is not recorded", async () => {
    const { send, calls } = fakeSend([{ kind: "halt", reason: "not_recorded" }]);
    const { emitter } = setup({ send });
    emitter.startView(lesson);
    await emitter.flush();
    emitter.noteInput();
    emitter.reached("20000000-0000-4000-8000-000000000001");
    await vi.advanceTimersByTimeAsync(10 * 60 * S);
    expect(calls).toHaveLength(1);
    expect(emitter.stats()).toMatchObject({ halted: "not_recorded", queued: 0 });
  });

  it("stop() ends the view, sends once more and leaves no timer", async () => {
    const { emitter, calls } = setup();
    emitter.startView(lesson);
    emitter.noteInput();
    emitter.stop();
    expect(calls.at(-1)!.events.map((e) => e.verb)).toEqual(["viewed", "left"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(emitter.startView(lesson)).toBeNull();
  });
});

describe("what the package never does", () => {
  it("never touches cookies or storage, holds no token, and calls only its own app", async () => {
    const trap = (name: string) => new Proxy({}, {
      get() { throw new Error(`${name} was read`); },
      set() { throw new Error(`${name} was written`); },
    });
    vi.stubGlobal("localStorage", trap("localStorage"));
    vi.stubGlobal("sessionStorage", trap("sessionStorage"));
    vi.stubGlobal("indexedDB", trap("indexedDB"));
    vi.stubGlobal("document", trap("document"));
    const beacons: string[] = [];
    vi.stubGlobal("navigator", { sendBeacon: (url: string) => { beacons.push(url); return true; } });
    const fetched: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      fetched.push({ url, init });
      return new Response(JSON.stringify({ accepted: 1, duplicate: 0, inactive: 0, rejected: {} }), { status: 200 });
    });

    const emitter = createEmitter({ path: "/api/engagement", surface: "portal" });
    emitter.startView({ kind: "page", ref: "portal/home" });
    emitter.noteInput();
    emitter.noteScroll();
    emitter.openedLink("https://example.com/a");
    await vi.advanceTimersByTimeAsync(60 * S);
    emitter.setVisible(false);
    emitter.pageHide();
    await vi.advanceTimersByTimeAsync(60 * S);
    expect(fetched.length).toBeGreaterThan(0);
    expect(beacons.length).toBeGreaterThan(0);
    expect(new Set([...fetched.map((f) => f.url), ...beacons])).toEqual(new Set(["/api/engagement"]));
    for (const f of fetched) {
      expect(Object.keys(f.init.headers as object)).toEqual(["content-type"]); // no Authorization, ever
      expect(f.init.mode).toBe("same-origin");
    }
  });

  it("has no option that takes a token or another origin", () => {
    for (const path of ["https://records.example/api/engagement/events", "//records.example/x", "/\\records.example/x", "api/engagement", "", undefined]) {
      const emitter = createEmitter({ path: path as never, surface: "portal" });
      expect(emitter.enabled).toBe(false);
      expect(emitter.offReason).toBe("bad_options");
    }
    expect(createEmitter({ path: "/api/engagement", surface: "portal", getToken: () => "t", endpoint: "https://x.example" } as never).enabled).toBe(true);
  });
});
