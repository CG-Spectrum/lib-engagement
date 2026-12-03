import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemClock, type Clock } from "./clock";
import { createVideoTracker, type VideoTracker } from "./video";
import { vimeoSource, type VimeoPlayerLike } from "./vimeo";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const out: [string, Record<string, unknown>][] = [];
  const playing: boolean[] = [];
  const tracker = createVideoTracker({ clock: systemClock, emit: (verb, payload) => out.push([verb, payload]), onPlayingChange: (p) => playing.push(p) });
  const segments = () => out.filter(([v]) => v === "video_segment").map(([, p]) => p);
  return { out, playing, tracker, segments };
}

/** Plays for `seconds` of wall time from `from`, reporting the playhead four times a second. */
function run(tracker: VideoTracker, from: number, seconds: number, rate = 1): number {
  let position = from;
  for (let i = 0; i < seconds * 4; i++) {
    vi.advanceTimersByTime(250);
    position += 0.25 * rate;
    tracker.handle({ type: "time", position });
  }
  return position;
}

describe("video tracker", () => {
  it("play then pause gives played, one segment, paused", () => {
    const { out, playing, tracker } = setup();
    tracker.handle({ type: "play", position: 0 });
    const at = run(tracker, 0, 12);
    tracker.handle({ type: "pause", position: at });
    expect(out).toEqual([
      ["video_played", { position: 0, rate: 1 }],
      ["video_segment", { from: 0, to: 12, rate: 1 }],
      ["video_paused", { position: 12, rate: 1 }],
    ]);
    expect(playing).toEqual([true, false]);
    tracker.handle({ type: "pause", position: at }); // a second pause says nothing
    tracker.handle({ type: "ended", position: at });
    expect(out).toHaveLength(3);
  });

  it("a seek while playing splits the segment at the jump", () => {
    const { out, tracker } = setup();
    tracker.handle({ type: "play", position: 0 });
    const at = run(tracker, 0, 10);
    tracker.handle({ type: "seeked", position: 100 });
    const end = run(tracker, 100, 5);
    tracker.handle({ type: "pause", position: end });
    expect(out.slice(1)).toEqual([
      ["video_segment", { from: 0, to: at, rate: 1 }],
      ["video_seeked", { position: 100, from_position: 10, rate: 1 }],
      ["video_segment", { from: 100, to: 105, rate: 1 }],
      ["video_paused", { position: 105, rate: 1 }],
    ]);
  });

  it("notices a jump from the playhead alone, before the player says seeked", () => {
    const { out, tracker, segments } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 10);
    vi.advanceTimersByTime(250);
    tracker.handle({ type: "time", position: 60 }); // the playhead is suddenly somewhere else
    expect(segments()).toEqual([{ from: 0, to: 10, rate: 1 }]);
    vi.advanceTimersByTime(250);
    tracker.handle({ type: "time", position: 60.25 });
    tracker.handle({ type: "seeked", position: 60 });
    expect(out.at(-1)).toEqual(["video_seeked", { position: 60, from_position: 10, rate: 1 }]);
    const end = run(tracker, 60.25, 4);
    tracker.handle({ type: "pause", position: end });
    expect(segments()).toEqual([{ from: 0, to: 10, rate: 1 }, { from: 60, to: 64.25, rate: 1 }]);
  });

  it("a seek while paused emits seeked and no segment", () => {
    const { out, tracker } = setup();
    tracker.handle({ type: "state", position: 30, rate: 1, playing: false });
    tracker.handle({ type: "time", position: 200 });
    tracker.handle({ type: "seeked", position: 200 });
    expect(out).toEqual([["video_seeked", { position: 200, from_position: 30, rate: 1 }]]);
  });

  it("a rate change closes the segment at the old rate and opens one at the new", () => {
    const { out, tracker } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 10);
    tracker.handle({ type: "rate", rate: 2 });
    const end = run(tracker, 10, 5, 2);
    tracker.handle({ type: "pause", position: end });
    expect(out.slice(1)).toEqual([
      ["video_segment", { from: 0, to: 10, rate: 1 }],
      ["video_rate", { position: 10, rate: 2 }],
      ["video_segment", { from: 10, to: 20, rate: 2 }],
      ["video_paused", { position: 20, rate: 2 }],
    ]);
    tracker.handle({ type: "rate", rate: 2 }); // the same rate again says nothing
    expect(out).toHaveLength(5);
  });

  it("closes a segment every 30 seconds, at a position the player reported", () => {
    const { tracker, segments } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 70);
    // The timer fires just before the playhead report for the same instant,
    // so each segment ends at the last position the player gave: 29.75.
    expect(segments()).toEqual([{ from: 0, to: 29.75, rate: 1 }, { from: 29.75, to: 59.75, rate: 1 }]);
    tracker.handle({ type: "pause", position: 70 });
    expect(segments()[2]).toEqual({ from: 59.75, to: 70, rate: 1 });
  });

  it("emits no empty segment when the player is stalled at a tick", () => {
    const { tracker, segments } = setup();
    tracker.handle({ type: "play", position: 5 });
    vi.advanceTimersByTime(90_000); // buffering: no playhead movement
    expect(segments()).toEqual([]);
    tracker.handle({ type: "pause", position: 5 });
    expect(segments()).toEqual([]);
  });

  it("a hidden tab closes the segment mid-play and nothing is recorded until it is seen again", () => {
    const { out, tracker, segments } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 8);
    tracker.suspend();
    expect(segments()).toEqual([{ from: 0, to: 8, rate: 1 }]);
    run(tracker, 8, 100); // still playing in the background
    expect(segments()).toHaveLength(1);
    tracker.resume();
    const end = run(tracker, 108, 4);
    tracker.handle({ type: "pause", position: end });
    expect(segments()).toEqual([{ from: 0, to: 8, rate: 1 }, { from: 108, to: 112, rate: 1 }]);
    expect(out.filter(([v]) => v === "video_played")).toHaveLength(1);
  });

  it("checkpoint closes and carries straight on", () => {
    const { tracker, segments } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 8);
    tracker.checkpoint();
    run(tracker, 8, 4);
    tracker.stop();
    expect(segments()).toEqual([{ from: 0, to: 8, rate: 1 }, { from: 8, to: 12, rate: 1 }]);
  });

  it("watching the same range twice gives two segments", () => {
    const { tracker, segments } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 10);
    tracker.handle({ type: "seeked", position: 0 });
    run(tracker, 0, 10);
    tracker.handle({ type: "pause", position: 10 });
    expect(segments()).toEqual([{ from: 0, to: 10, rate: 1 }, { from: 0, to: 10, rate: 1 }]);
  });

  it("ended is its own event at the last second, and stop closes what is open", () => {
    const a = setup();
    a.tracker.handle({ type: "play", position: 590 });
    run(a.tracker, 590, 10);
    a.tracker.handle({ type: "ended", position: 600 });
    expect(a.out.slice(1)).toEqual([["video_segment", { from: 590, to: 600, rate: 1 }], ["video_ended", { position: 600 }]]);

    const b = setup();
    b.tracker.handle({ type: "play", position: 0 });
    run(b.tracker, 0, 3);
    b.tracker.stop();
    expect(b.out.slice(1)).toEqual([["video_segment", { from: 0, to: 3, rate: 1 }]]);
    expect(b.playing).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stopped closes the segment with no verb, since nobody pressed pause", () => {
    const { out, playing, tracker } = setup();
    tracker.handle({ type: "play", position: 0 });
    run(tracker, 0, 6);
    tracker.handle({ type: "stopped", position: 6 });
    expect(out.slice(1)).toEqual([["video_segment", { from: 0, to: 6, rate: 1 }]]);
    expect(playing).toEqual([true, false]);
    tracker.handle({ type: "stopped", position: 6 }); // when not playing, nothing
    expect(out).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("picks up a player that is already playing, without a played event", () => {
    const { out, tracker } = setup();
    tracker.handle({ type: "state", position: 40, rate: 1.5, playing: true });
    const end = run(tracker, 40, 4, 1.5);
    tracker.handle({ type: "pause", position: end });
    expect(out).toEqual([["video_segment", { from: 40, to: 46, rate: 1.5 }], ["video_paused", { position: 46, rate: 1.5 }]]);
  });
});

describe("buffering", () => {
  /** A hand-driven clock: no real or fake timers, so nothing here depends on the runtime's. */
  function manualClock() {
    let t = 0;
    let next = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const clock: Clock = {
      now: () => t,
      mono: () => t,
      setTimeout: (fn, ms) => { const id = next++; timers.set(id, { at: t + ms, fn }); return id; },
      clearTimeout: (id) => { timers.delete(id as number); },
    };
    const advance = (ms: number): void => {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
      }
      t = end;
    };
    return { clock, advance, pending: () => timers.size };
  }
  function setupManual() {
    const { clock, advance, pending } = manualClock();
    const out: [string, Record<string, unknown>][] = [];
    const playing: boolean[] = [];
    const tracker = createVideoTracker({ clock, emit: (verb, payload) => out.push([verb, payload]), onPlayingChange: (p) => playing.push(p) });
    /** Plays on for `seconds` from `from`, the playhead reported four times a second. */
    const play = (from: number, seconds: number): number => {
      let position = from;
      for (let i = 0; i < seconds * 4; i++) {
        advance(250);
        position += 0.25;
        tracker.handle({ type: "time", position });
      }
      return position;
    };
    return { out, playing, tracker, advance, pending, play };
  }

  it("a video waiting more than 10 seconds stops counting, with no verb, and counts again when it has data", () => {
    const { out, playing, tracker, advance, play } = setupManual();
    tracker.handle({ type: "play", position: 0 });
    play(0, 8);
    tracker.handle({ type: "buffering" });
    advance(9_999);
    expect(playing).toEqual([true]); // not yet
    advance(1);
    expect(playing).toEqual([true, false]);
    expect(out).toEqual([["video_played", { position: 0, rate: 1 }], ["video_segment", { from: 0, to: 8, rate: 1 }]]);
    advance(10 * 60_000); // stuck for ten minutes: nothing more, and nothing says playing
    expect(out).toHaveLength(2);
    tracker.handle({ type: "buffered" });
    expect(playing).toEqual([true, false, true]);
    const end = play(8, 4);
    tracker.handle({ type: "pause", position: end });
    expect(out.slice(2)).toEqual([["video_segment", { from: 8, to: 12, rate: 1 }], ["video_paused", { position: 12, rate: 1 }]]);
    expect(playing).toEqual([true, false, true, false]);
  });

  it("a short wait changes nothing", () => {
    const { out, playing, tracker, advance, pending, play } = setupManual();
    tracker.handle({ type: "play", position: 0 });
    play(0, 4);
    tracker.handle({ type: "buffering" });
    advance(6_000);
    tracker.handle({ type: "buffered" });
    advance(15_000); // past where the stall would have fired, short of the 30-second checkpoint
    expect(playing).toEqual([true]);
    expect(out).toEqual([["video_played", { position: 0, rate: 1 }]]);
    expect(pending()).toBe(1); // only the 30-second segment timer
  });

  it("the playhead moving on cancels a wait, and ends a stall", () => {
    const { out, playing, tracker, advance, play } = setupManual();
    tracker.handle({ type: "play", position: 0 });
    play(0, 2);
    tracker.handle({ type: "buffering" }); // an HTML5 `stalled` while the buffer still plays
    play(2, 12);
    expect(playing).toEqual([true]);

    tracker.handle({ type: "buffering" });
    advance(15_000);
    expect(playing).toEqual([true, false]);
    tracker.handle({ type: "time", position: 14 }); // the same position: not progress
    expect(playing).toEqual([true, false]);
    const end = play(14, 2); // no `buffered` from this player, but the playhead moves
    expect(playing).toEqual([true, false, true]);
    tracker.handle({ type: "pause", position: end });
    expect(out.filter(([v]) => v === "video_segment").map(([, p]) => p)).toEqual([
      { from: 0, to: 14, rate: 1 }, { from: 14.25, to: 16, rate: 1 },
    ]);
  });

  it("a pause during a stall is still a pause, and buffering while paused is ignored", () => {
    const { out, playing, tracker, advance, pending } = setupManual();
    tracker.handle({ type: "buffering" }); // not playing: nothing to stop
    expect(pending()).toBe(0);
    tracker.handle({ type: "play", position: 3 });
    tracker.handle({ type: "buffering" });
    advance(10_000);
    tracker.handle({ type: "pause", position: 3 });
    expect(out).toEqual([["video_played", { position: 3, rate: 1 }], ["video_paused", { position: 3, rate: 1 }]]);
    expect(playing).toEqual([true, false]); // told stopped once, not twice
    expect(pending()).toBe(0);
  });
});

describe("vimeo adapter", () => {
  function fakePlayer(state?: { paused: boolean; time: number; rate: number }) {
    const handlers = new Map<string, Set<(data: any) => void>>();
    const player: VimeoPlayerLike & { fire(name: string, data: unknown): void; count(): number } = {
      on: (name, cb) => void (handlers.get(name) ?? handlers.set(name, new Set()).get(name)!).add(cb),
      off: (name, cb) => void (cb ? handlers.get(name)?.delete(cb) : handlers.delete(name)),
      fire: (name, data) => handlers.get(name)?.forEach((cb) => cb(data)),
      count: () => [...handlers.values()].reduce((n, s) => n + s.size, 0),
      ...(state ? {
        getPaused: async () => state.paused, getCurrentTime: async () => state.time, getPlaybackRate: async () => state.rate,
      } : {}),
    };
    return player;
  }

  it("turns Vimeo's events into player events and lets go on unsubscribe", () => {
    const player = fakePlayer();
    const seen: unknown[] = [];
    const stop = vimeoSource(player).subscribe((e) => seen.push(e));
    player.fire("play", { seconds: 1, percent: 0.1, duration: 10 });
    player.fire("timeupdate", { seconds: 1.25 });
    player.fire("seeked", { seconds: 7 });
    player.fire("playbackratechange", { playbackRate: 1.5 });
    player.fire("bufferstart", undefined);
    player.fire("bufferend", undefined);
    player.fire("pause", { seconds: 8 });
    player.fire("ended", { seconds: 10 });
    player.fire("timeupdate", {}); // no position: ignored
    expect(seen).toEqual([
      { type: "play", position: 1 }, { type: "time", position: 1.25 }, { type: "seeked", position: 7 },
      { type: "rate", rate: 1.5 }, { type: "buffering" }, { type: "buffered" },
      { type: "pause", position: 8 }, { type: "ended", position: 10 },
    ]);
    stop();
    expect(player.count()).toBe(0);
    player.fire("play", { seconds: 1 });
    expect(seen).toHaveLength(8);
  });

  it("reports where the player already is", async () => {
    const seen: unknown[] = [];
    vimeoSource(fakePlayer({ paused: false, time: 42, rate: 1.25 })).subscribe((e) => seen.push(e));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ type: "state", position: 42, rate: 1.25, playing: true }]);
  });
});
