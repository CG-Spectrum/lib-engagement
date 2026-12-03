import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERBS, type WireEvent } from "./contract";
import { createEmitter, type Emitter, type EmitterOptions } from "./emitter";
import { HTML5_EVENTS, html5Source, trackHtml5Video, type Html5SourceOptions } from "./html5";
import { fakeSend, manualClock } from "./testing";
import type { PlayerEvent } from "./video";

/** Every emitter a test makes, stopped after it so no timer outlives its test. */
const emitters: Emitter[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const e of emitters.splice(0)) e.stop();
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** Lets settled promises run. Microtasks only: no timer, real or fake. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const S = 1000;
const MIN = 60 * S;
const lesson = { kind: "lesson", ref: "10000000-0000-4000-8000-000000000001", version: "v3" } as const;
const VIDEO_A = "30000000-0000-4000-8000-00000000000a";
const VIDEO_B = "30000000-0000-4000-8000-00000000000b";
const SECRET_SRC = "https://media.example.com/private/lesson-7.mp4?token=s3cr3t&student=42";

/**
 * A fake HTMLVideoElement built on EventTarget. It fires events in the order a
 * browser does. Reading src, currentSrc or poster throws, so a test fails if
 * the adapter ever looks at a URL.
 */
class FakeVideo extends EventTarget {
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  ended = false;
  muted = false;
  volume = 1;
  autoplay = false;
  isConnected = true;
  duration = 600;
  loop = false;
  readonly attrs = new Map<string, string>();
  readonly listening = new Map<string, number>();
  urlReads = 0;

  constructor(attrs: Record<string, string> = {}) {
    super();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }

  get src(): string { this.urlReads++; throw new Error("src read"); }
  get currentSrc(): string { this.urlReads++; throw new Error("currentSrc read"); }
  get poster(): string { this.urlReads++; throw new Error("poster read"); }

  getAttribute(name: string): string | null {
    if (name === "src" || name === "poster") this.urlReads++;
    return this.attrs.get(name) ?? null;
  }
  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listening.set(type, (this.listening.get(type) ?? 0) + 1);
    super.addEventListener(type, listener);
  }
  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listening.set(type, (this.listening.get(type) ?? 0) - 1);
    super.removeEventListener(type, listener);
  }
  listeners(): number {
    return [...this.listening.values()].reduce((a, b) => a + b, 0);
  }

  fire(type: string): void { this.dispatchEvent(new Event(type)); }

  play(): void {
    if (!this.paused) return;
    this.paused = false;
    this.ended = false;
    this.fire("play");
    this.fire("playing");
  }
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.fire("timeupdate");
    this.fire("pause");
  }
  /** Plays on for `seconds`, the playhead reported four times a second. */
  async advance(seconds: number): Promise<void> {
    for (let i = 0; i < seconds * 4; i++) {
      await vi.advanceTimersByTimeAsync(250);
      if (this.paused) continue;
      this.currentTime = Math.min(this.duration, this.currentTime + 0.25 * this.playbackRate);
      this.fire("timeupdate");
    }
  }
  /**
   * As `advance`, but time moves with `tick` and nothing waits on a timer:
   * once a simulated second it only lets settled promises (a finished send)
   * run.
   */
  async playFor(seconds: number, tick: (ms: number) => void): Promise<void> {
    for (let i = 0; i < seconds * 4; i++) {
      tick(250);
      if (i % 4 === 3) await settle();
      if (this.paused) continue;
      this.currentTime = Math.min(this.duration, this.currentTime + 0.25 * this.playbackRate);
      this.fire("timeupdate");
    }
  }
  seek(to: number): void {
    this.fire("seeking");
    this.currentTime = to;
    this.fire("timeupdate");
    this.fire("seeked");
  }
  setRate(rate: number): void {
    this.playbackRate = rate;
    this.fire("ratechange");
  }
  /** Runs to the end the way the spec does: timeupdate, pause, ended. */
  reachEnd(): void {
    this.currentTime = this.duration;
    this.ended = true;
    this.paused = true;
    this.fire("timeupdate");
    this.fire("pause");
    this.fire("ended");
  }
  setMuted(muted: boolean): void {
    this.muted = muted;
    this.fire("volumechange");
  }
  /** Taken out of the page: the browser pauses it. */
  remove({ silently = false } = {}): void {
    this.isConnected = false;
    if (silently) return;
    this.paused = true;
    this.fire("timeupdate");
    this.fire("pause");
  }
  /** A new src: the load algorithm resets the element. No `pause` is fired. */
  changeSource(attrs: Record<string, string> = {}): void {
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
    this.paused = true;
    this.ended = false;
    this.currentTime = 0;
    this.fire("emptied");
    this.fire("timeupdate");
  }
}

function listen(video: FakeVideo, options?: Html5SourceOptions) {
  const seen: PlayerEvent[] = [];
  const stop = html5Source(video, options).subscribe((e) => seen.push(e));
  const kinds = () => seen.filter((e) => e.type !== "time" && e.type !== "state");
  return { seen, stop, kinds };
}

describe("html5 source", () => {
  it("maps each media event to the same player event the Vimeo source gives", async () => {
    const video = new FakeVideo();
    const { seen, stop, kinds } = listen(video);
    expect(seen).toEqual([{ type: "state", position: 0, rate: 1, playing: false }]);
    video.play();
    await video.advance(2);
    video.seek(100);
    video.setRate(1.5);
    await video.advance(2);
    video.pause();
    expect(kinds()).toEqual([
      { type: "play", position: 0 },
      { type: "seeked", position: 100, from: 2 },
      { type: "rate", rate: 1.5 },
      { type: "pause", position: 103 },
    ]);
    expect(seen.filter((e) => e.type === "time")).toHaveLength(2 * 4 + 1 + 2 * 4 + 1);
    expect(seen).toContainEqual({ type: "time", position: 1.25 });

    expect(video.listeners()).toBe(HTML5_EVENTS.length);
    stop();
    expect(video.listeners()).toBe(0);
    video.play();
    expect(seen.at(-1)).toEqual({ type: "pause", position: 103 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a pause at the end is sent as the end, once; an ended with no pause is the end too", async () => {
    const a = new FakeVideo();
    const one = listen(a);
    a.currentTime = 590;
    a.play();
    await a.advance(4);
    a.reachEnd();
    expect(one.kinds()).toEqual([{ type: "play", position: 590 }, { type: "ended", position: 600 }]);

    const b = new FakeVideo();
    const two = listen(b);
    b.play();
    await b.advance(1);
    b.currentTime = 600;
    b.ended = true;
    b.paused = true;
    b.fire("ended"); // no pause before it
    expect(two.kinds()).toEqual([{ type: "play", position: 0 }, { type: "ended", position: 600 }]);
  });

  it("reports where the element already is", () => {
    const video = new FakeVideo();
    video.currentTime = 42;
    video.playbackRate = 1.25;
    video.paused = false;
    const { seen } = listen(video);
    expect(seen).toEqual([{ type: "state", position: 42, rate: 1.25, playing: true }]);
  });

  it("a muted autoplay video is not counted until it is unmuted", async () => {
    const video = new FakeVideo();
    video.autoplay = true;
    video.muted = true;
    const { kinds, seen } = listen(video);
    video.play();
    await video.advance(10);
    expect(kinds()).toEqual([]);
    expect(seen.filter((e) => e.type === "time")).toEqual([]);
    video.setMuted(false);
    await video.advance(2);
    video.setMuted(true); // muting again later does not take it back
    video.pause();
    expect(kinds()).toEqual([{ type: "play", position: 10 }, { type: "pause", position: 12 }]);
  });

  it("a muted autoplay video played again after a pause is counted, sound or not", async () => {
    const video = new FakeVideo();
    video.autoplay = true;
    video.muted = true;
    const { kinds } = listen(video);
    video.play();
    await video.advance(10);
    video.pause(); // the person stopped the silent demo ...
    expect(kinds()).toEqual([]); // ... which was never counted, so no pause is sent
    video.play(); // ... and started it again: they chose to watch it
    await video.advance(3);
    video.pause();
    expect(kinds()).toEqual([{ type: "play", position: 10 }, { type: "pause", position: 13 }]);

    // A new src is a new video: autoplay is held again until it is paused or unmuted.
    video.changeSource();
    video.play();
    await video.advance(2);
    expect(kinds()).toHaveLength(2);
  });

  it("the end of a muted autoplay loop is not a pause", async () => {
    const video = new FakeVideo();
    Object.assign(video, { autoplay: true, muted: true, duration: 5 });
    const { kinds } = listen(video);
    video.play();
    await video.advance(5);
    video.reachEnd(); // `pause` with `ended` true: the video ran out, nobody pressed anything
    video.play();
    await video.advance(2);
    expect(kinds()).toEqual([]);
  });

  it("passes buffering on while counted, and only a `playing` that ends a wait", async () => {
    const video = new FakeVideo();
    const { kinds } = listen(video);
    video.fire("waiting"); // not playing yet: nothing
    video.play(); // fires `playing` too, with no wait before it: nothing extra
    video.fire("waiting");
    video.fire("stalled");
    video.fire("playing");
    video.fire("playing"); // a second one ends nothing
    expect(kinds()).toEqual([
      { type: "play", position: 0 }, { type: "buffering" }, { type: "buffering" }, { type: "buffered" },
    ]);

    const held = new FakeVideo();
    Object.assign(held, { autoplay: true, muted: true });
    const quiet = listen(held);
    held.play();
    held.fire("waiting");
    held.fire("playing");
    expect(quiet.kinds()).toEqual([]);
  });

  it("a muted autoplay video already playing starts held; countMutedAutoplay counts it", () => {
    const held = new FakeVideo();
    Object.assign(held, { autoplay: true, muted: true, paused: false });
    expect(listen(held).seen).toEqual([{ type: "state", position: 0, rate: 1, playing: false }]);

    const counted = new FakeVideo();
    counted.autoplay = true;
    counted.volume = 0; // volume 0 is silent too
    const { kinds } = listen(counted, { countMutedAutoplay: true });
    counted.play();
    expect(kinds()).toEqual([{ type: "play", position: 0 }]);
  });

  it("a video removed from the page stops with no verb", async () => {
    const video = new FakeVideo();
    const { kinds } = listen(video);
    video.play();
    await video.advance(3);
    video.remove();
    expect(kinds()).toEqual([{ type: "play", position: 0 }, { type: "stopped", position: 3 }]);
  });

  it("notices a removal that fires nothing, within the watch interval", async () => {
    const video = new FakeVideo();
    const { kinds } = listen(video);
    video.play();
    await video.advance(3);
    video.remove({ silently: true });
    expect(kinds()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * S);
    expect(kinds()).toEqual([{ type: "play", position: 0 }, { type: "stopped", position: 3 }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a new src ends what was playing at the last position it reached", async () => {
    const video = new FakeVideo();
    const { kinds } = listen(video);
    video.play();
    await video.advance(8);
    video.changeSource();
    expect(kinds()).toEqual([{ type: "play", position: 0 }, { type: "stopped", position: 8 }]);
  });

  it("never reads a URL from the element", async () => {
    const video = new FakeVideo();
    const { stop } = listen(video);
    video.play();
    await video.advance(2);
    video.seek(30);
    video.changeSource();
    stop();
    expect(video.urlReads).toBe(0);
  });
});

describe("html5 video through the emitter", () => {
  function setup(extra: Partial<EmitterOptions> = {}) {
    const { send, calls } = fakeSend();
    const emitter = createEmitter({ path: "/api/engagement", surface: "lessons", send, ...extra });
    emitters.push(emitter);
    const sent = (): WireEvent[] => calls.flatMap((c) => c.events);
    const verbs = (ref?: string) => sent().filter((e) => e.verb.startsWith("video_") && (!ref || e.object_ref === ref));
    emitter.startView(lesson);
    return { emitter, sent, verbs };
  }
  const video = (ref = VIDEO_A, version = "v1") => new FakeVideo({ "data-cgsi-video": ref, "data-cgsi-video-version": version, src: SECRET_SRC });

  it("sends every video verb against the ref in the data attribute", async () => {
    const { emitter, verbs } = setup();
    const el = video();
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(10);
    el.seek(100);
    await el.advance(2);
    el.setRate(2);
    await el.advance(2);
    el.pause();
    el.currentTime = 590;
    el.play();
    await el.advance(5);
    el.reachEnd();
    await emitter.flush();
    expect(verbs().map((e) => [e.verb, e.payload])).toEqual([
      ["video_played", { position: 0, rate: 1 }],
      ["video_segment", { from: 0, to: 10, rate: 1 }],
      ["video_seeked", { position: 100, from_position: 10, rate: 1 }],
      ["video_segment", { from: 100, to: 102, rate: 1 }],
      ["video_rate", { position: 102, rate: 2 }],
      ["video_segment", { from: 102, to: 106, rate: 2 }],
      ["video_paused", { position: 106, rate: 2 }],
      ["video_played", { position: 590, rate: 2 }],
      ["video_segment", { from: 590, to: 600, rate: 2 }],
      ["video_ended", { position: 600 }],
    ]);
    expect(verbs().every((e) => e.object_kind === "video" && e.object_ref === VIDEO_A && e.object_version === "v1")).toBe(true);
  });

  it("marks playing for the heartbeat while it plays, with no input, uncapped", async () => {
    // 45 minutes is 10,800 playhead reports. Driven by the emitter's own clock,
    // advanced by hand with no waiting, so it takes the same short time under
    // any load and leaves no timer running. The adapter's in-page check is on
    // the runtime's timers, faked here and moved on in step.
    const { clock, advance } = manualClock();
    const tick = (ms: number): void => {
      advance(ms);
      vi.advanceTimersByTime(ms);
    };
    const { emitter, sent } = setup({ clock });
    const el = video();
    trackHtml5Video(emitter, el);
    el.play();
    await el.playFor(45 * 60, tick);
    el.pause();
    tick(5 * MIN);
    await settle();
    await emitter.flush();
    const beats = sent().filter((e) => e.verb === "active");
    // 45 minutes of playback, then 60 seconds of "stopped playing within the window".
    expect(beats).toHaveLength(45 * 4 + 4);
    expect(beats.every((b) => b.payload.playing === true && b.payload.input === false && b.payload.scrolled === false)).toBe(true);
  });

  it("a muted autoplay video earns no active time until it is unmuted", async () => {
    const { emitter, sent, verbs } = setup();
    const el = video();
    el.autoplay = true;
    el.muted = true;
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(5 * 60);
    await emitter.flush();
    expect(sent().filter((e) => e.verb === "active")).toEqual([]);
    expect(verbs()).toEqual([]);
    el.setMuted(false);
    await el.advance(30);
    await emitter.flush();
    expect(sent().filter((e) => e.verb === "active").length).toBeGreaterThan(0);
    expect(verbs()[0]).toMatchObject({ verb: "video_played", payload: { position: 300 } });
  });

  it("a hidden tab closes the segment and records nothing until it is seen again, as with Vimeo", async () => {
    const { emitter, sent, verbs } = setup();
    const el = video();
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(6);
    emitter.setVisible(false);
    const before = sent().filter((e) => e.verb === "active").length;
    await el.advance(60);
    expect(sent().filter((e) => e.verb === "active")).toHaveLength(before); // no heartbeat from a hidden tab
    emitter.setVisible(true);
    await el.advance(4);
    el.pause();
    await emitter.flush();
    expect(verbs().filter((e) => e.verb === "video_segment").map((e) => e.payload)).toEqual([
      { from: 0, to: 6, rate: 1 }, { from: 66, to: 70, rate: 1 },
    ]);
  });

  it("keeps several videos on a page apart", async () => {
    const { emitter, sent, verbs } = setup();
    const a = video(VIDEO_A);
    const b = video(VIDEO_B, "v7");
    trackHtml5Video(emitter, a);
    trackHtml5Video(emitter, b);
    a.play();
    await Promise.all([a.advance(4), b.advance(4)]);
    b.currentTime = 50;
    b.play();
    a.pause();
    await b.advance(120); // b still plays: the heartbeat still says playing
    b.pause();
    await emitter.flush();
    expect(verbs(VIDEO_A).filter((e) => e.verb === "video_segment").map((e) => e.payload)).toEqual([{ from: 0, to: 4, rate: 1 }]);
    expect(verbs(VIDEO_B).filter((e) => e.verb === "video_segment").map((e) => e.payload)).toEqual([
      { from: 50, to: 79.75, rate: 1 }, { from: 79.75, to: 109.75, rate: 1 }, { from: 109.75, to: 139.75, rate: 1 },
      { from: 139.75, to: 169.75, rate: 1 }, { from: 169.75, to: 170, rate: 1 },
    ]);
    expect(verbs(VIDEO_B).every((e) => e.object_version === "v7")).toBe(true);
    const beats = sent().filter((e) => e.verb === "active");
    expect(beats.length).toBeGreaterThanOrEqual(8);
    expect(beats.every((e) => e.payload.playing === true)).toBe(true);
  });

  it("a removed video stops counting as playing", async () => {
    const { emitter, sent, verbs } = setup();
    const el = video();
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(10);
    el.remove({ silently: true });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await emitter.flush();
    expect(verbs().map((e) => e.verb)).toEqual(["video_played", "video_segment"]); // no pause nobody pressed
    expect(verbs()[1]!.payload).toEqual({ from: 0, to: 10, rate: 1 });
    // The watch notices within 5 seconds, then 60 seconds of "stopped within the window".
    expect(sent().filter((e) => e.verb === "active")).toHaveLength(4 + 1);
  });

  it("a new src and data attribute carries on against the new ref", async () => {
    const { emitter, verbs } = setup();
    const el = video(VIDEO_A);
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(5);
    el.changeSource({ "data-cgsi-video": VIDEO_B, "data-cgsi-video-version": "v2" });
    el.play();
    await el.advance(3);
    el.pause();
    await emitter.flush();
    expect(verbs(VIDEO_A).map((e) => [e.verb, e.payload])).toEqual([
      ["video_played", { position: 0, rate: 1 }], ["video_segment", { from: 0, to: 5, rate: 1 }],
    ]);
    expect(verbs(VIDEO_B).map((e) => [e.verb, e.payload, e.object_version])).toEqual([
      ["video_played", { position: 0, rate: 1 }, "v2"], ["video_segment", { from: 0, to: 3, rate: 1 }, "v2"],
      ["video_paused", { position: 3, rate: 1 }, "v2"],
    ]);
  });

  it("a ref passed in stops at a new src; stop lets go of the element", async () => {
    const { emitter, verbs } = setup();
    const el = new FakeVideo();
    const handle = trackHtml5Video(emitter, el, { ref: VIDEO_A, version: "v9" });
    el.play();
    await el.advance(5);
    el.changeSource();
    el.play();
    await el.advance(5);
    el.pause();
    await emitter.flush();
    expect(verbs().map((e) => e.verb)).toEqual(["video_played", "video_segment"]);
    expect(verbs()[0]!.object_version).toBe("v9");
    handle.stop();
    expect(el.listeners()).toBe(0);
  });

  it("a stalled video stops counting as playing after 10 seconds, and counts again when it plays on", async () => {
    const { emitter, sent, verbs } = setup();
    const el = video();
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(8);
    el.fire("waiting"); // the network gives out: the playhead stops, `paused` stays false
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await emitter.flush();
    // 8 seconds played, 10 seconds waiting, then 60 seconds of "stopped within the window".
    // Without the cap, ten minutes stuck would have sent 40 heartbeats saying playing.
    const stuck = sent().filter((e) => e.verb === "active");
    expect(stuck).toHaveLength(5);
    expect(verbs().map((e) => [e.verb, e.payload])).toEqual([
      ["video_played", { position: 0, rate: 1 }], ["video_segment", { from: 0, to: 8, rate: 1 }],
    ]);

    el.fire("playing"); // data again
    await el.advance(20);
    el.pause();
    await emitter.flush();
    expect(verbs().slice(2).map((e) => [e.verb, e.payload])).toEqual([
      ["video_segment", { from: 8, to: 28, rate: 1 }], ["video_paused", { position: 28, rate: 1 }],
    ]);
    expect(sent().filter((e) => e.verb === "active").length).toBeGreaterThan(stuck.length);
  });

  it("a ref must be a UUID, from the attribute or the options; with none valid nothing is tracked", async () => {
    const { emitter, verbs } = setup();
    const els = [
      video("lesson-7-intro"),
      video("https://media.example.com/v/42"),
      video(`${VIDEO_A}x`),
      video(""),
      video(VIDEO_A, "bad version!"),
    ];
    for (const el of els) {
      trackHtml5Video(emitter, el);
      expect(el.listeners()).toBe(1); // only the `emptied` watch, waiting for a new src and attribute
    }
    const passed = new FakeVideo();
    trackHtml5Video(emitter, passed, { ref: "video-42" });
    expect(passed.listeners()).toBe(1);
    const shadowed = video(VIDEO_A); // a bad ref passed in is not rescued by a good attribute
    trackHtml5Video(emitter, shadowed, { ref: "video-42" });
    for (const el of [...els, passed, shadowed]) {
      el.play();
      await el.advance(2);
      el.pause();
    }
    await emitter.flush();
    expect(verbs()).toEqual([]);
    expect(emitter.stats().invalid).toEqual({});

    // A good attribute arriving with a new src is picked up.
    const later = els[0]!;
    later.changeSource({ "data-cgsi-video": VIDEO_B });
    later.play();
    await later.advance(1);
    later.pause();
    await emitter.flush();
    expect(verbs(VIDEO_B).map((e) => e.verb)).toEqual(["video_played", "video_segment", "video_paused"]);
  });

  it("tracks nothing with no ref, and nothing when the emitter is off", () => {
    const { emitter } = setup();
    const bare = new FakeVideo();
    trackHtml5Video(emitter, bare).stop();
    expect(bare.listeners()).toBe(0);

    const off = createEmitter({ path: "/api/engagement", surface: "lessons", enabled: false });
    const el = video();
    trackHtml5Video(off, el);
    expect(el.listeners()).toBe(0);
  });

  it("sends nothing personal or URL-like", async () => {
    const { emitter, sent } = setup();
    const el = video();
    trackHtml5Video(emitter, el);
    el.play();
    await el.advance(40);
    el.seek(10);
    el.setRate(1.5);
    await el.advance(5);
    el.reachEnd();
    emitter.endView();
    await emitter.flush();
    const events = sent();
    expect(el.urlReads).toBe(0);
    const text = JSON.stringify(events);
    expect(text).not.toMatch(/https?:|blob:|data:|media\.example|lesson-7|token|s3cr3t|student|\.mp4/i);
    for (const e of events) {
      const rule = VERBS[e.verb];
      expect(Object.keys(e.payload).every((k) => (rule.required as readonly string[]).includes(k) || (rule.allowed as readonly string[]).includes(k))).toBe(true);
      expect(Object.keys(e).sort()).toEqual(
        ["contract_version", "event_id", "occurred_at", "payload", "verb", "view_id", ...(e.object_kind ? ["object_kind", "object_ref"] : []), ...(e.object_version ? ["object_version"] : [])].sort(),
      );
    }
  });
});
