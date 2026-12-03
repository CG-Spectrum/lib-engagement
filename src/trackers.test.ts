import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActivityTracker, type ActivityFlags } from "./activity";
import { createBlockTracker } from "./blocks";
import { systemClock } from "./clock";
import { countingUuid } from "./testing";
import { createViewTracker } from "./view";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const S = 1000;
const MIN = 60 * S;

describe("view tracker", () => {
  function setup() {
    const out: { view: string; verb: string; payload: Record<string, unknown>; ref: string }[] = [];
    const views = createViewTracker({
      clock: systemClock, uuid: countingUuid(),
      emit: (view, verb, payload) => out.push({ view: view.id, verb, payload, ref: view.object.ref }),
    });
    return { out, views };
  }

  it("gives each view its own id, emits viewed on start and left on end", () => {
    const { out, views } = setup();
    const a = views.start({ kind: "lesson", ref: "10000000-0000-4000-8000-000000000001", version: "v1" });
    vi.advanceTimersByTime(90 * S);
    views.end();
    expect(out).toEqual([
      { view: a, verb: "viewed", payload: {}, ref: "10000000-0000-4000-8000-000000000001" },
      { view: a, verb: "left", payload: { seconds_visible: 90 }, ref: "10000000-0000-4000-8000-000000000001" },
    ]);
    expect(views.current()).toBeNull();
    views.end();
    expect(out).toHaveLength(2); // left is sent once
  });

  it("counts only the seconds the tab was visible", () => {
    const { out, views } = setup();
    views.start({ kind: "lesson", ref: "10000000-0000-4000-8000-000000000001" });
    vi.advanceTimersByTime(20 * S);
    views.setVisible(false);
    vi.advanceTimersByTime(300 * S);
    views.setVisible(true);
    vi.advanceTimersByTime(10 * S);
    views.setVisible(false);
    vi.advanceTimersByTime(50 * S);
    views.end();
    expect(out[1]!.payload).toEqual({ seconds_visible: 30 });
  });

  it("ends the open view when the next starts, and names it as the referrer", () => {
    const { out, views } = setup();
    const a = views.start({ kind: "lesson", ref: "10000000-0000-4000-8000-000000000001" });
    vi.advanceTimersByTime(5 * S);
    const b = views.start({ kind: "page", ref: "portal/home" });
    expect(a).not.toBe(b);
    expect(out.map((e) => [e.view === a ? "a" : "b", e.verb])).toEqual([["a", "viewed"], ["a", "left"], ["b", "viewed"]]);
    expect(out[2]!.payload).toEqual({ referrer_view_id: a });
  });
});

describe("activity rule v1", () => {
  function setup() {
    const beats: (ActivityFlags & { at: number })[] = [];
    const start = Date.now();
    const activity = createActivityTracker({ clock: systemClock, emit: (flags) => beats.push({ ...flags, at: (Date.now() - start) / S }) });
    activity.start();
    return { beats, activity };
  }

  it("sends nothing with no signal", () => {
    const { beats } = setup();
    vi.advanceTimersByTime(5 * MIN);
    expect(beats).toEqual([]);
  });

  it("sends a heartbeat every 15 seconds while there was input in the last 60", () => {
    const { beats, activity } = setup();
    activity.noteInput(); // at 0
    vi.advanceTimersByTime(2 * MIN);
    expect(beats.map((b) => b.at)).toEqual([15, 30, 45, 60]); // 60 seconds old still counts, 75 does not
    expect(beats[0]).toMatchObject({ input: true, scrolled: false, playing: false });
  });

  it("counts input 59 seconds ago and not input 61 seconds ago", () => {
    const { beats, activity } = setup();
    vi.advanceTimersByTime(1 * S);
    activity.noteInput(); // at 1: 59 old at the 60 tick, 74 old at the 75 tick
    vi.advanceTimersByTime(89 * S);
    expect(beats.map((b) => b.at)).toEqual([15, 30, 45, 60]);

    const second = setup();
    vi.advanceTimersByTime(14 * S);
    second.activity.noteInput(); // at 14: 46 old at 60, 61 old at 75
    vi.advanceTimersByTime(86 * S);
    expect(second.beats.map((b) => b.at)).toEqual([15, 30, 45, 60]);
    expect(second.beats.some((b) => b.at === 75)).toBe(false);
  });

  it("reports scrolling apart from input", () => {
    const { beats, activity } = setup();
    activity.noteScroll();
    vi.advanceTimersByTime(15 * S);
    expect(beats[0]).toMatchObject({ input: false, scrolled: true, playing: false });
  });

  it("sends nothing while the tab is hidden, whatever happens in it", () => {
    const { beats, activity } = setup();
    activity.noteInput();
    activity.setVisible(false);
    expect(activity.running()).toBe(false);
    activity.noteInput();
    activity.setPlaying("v", true);
    vi.advanceTimersByTime(10 * MIN);
    expect(beats).toEqual([]);
    activity.setVisible(true);
    vi.advanceTimersByTime(15 * S);
    expect(beats).toHaveLength(1);
    expect(beats[0]).toMatchObject({ playing: true });
  });

  it("counts a playing video with no input, for as long as it plays", () => {
    const { beats, activity } = setup();
    activity.setPlaying("v", true);
    vi.advanceTimersByTime(45 * MIN);
    expect(beats).toHaveLength(45 * 4);
    expect(beats.every((b) => b.playing && !b.input && !b.scrolled)).toBe(true);
    activity.setPlaying("v", false);
    beats.length = 0;
    vi.advanceTimersByTime(5 * MIN);
    expect(beats).toHaveLength(4); // playback in the last 60 seconds, then nothing
  });

  it("stops the timer after 30 minutes with no signal and starts again on the next", () => {
    const { beats, activity } = setup();
    activity.noteInput();
    vi.advanceTimersByTime(29 * MIN + 59 * S);
    expect(activity.running()).toBe(true);
    vi.advanceTimersByTime(1 * S);
    expect(activity.running()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3 * 60 * MIN);
    expect(beats).toHaveLength(4);
    activity.noteScroll();
    expect(activity.running()).toBe(true);
    vi.advanceTimersByTime(15 * S);
    expect(beats).toHaveLength(5);
  });

  it("sends nothing once the view has ended", () => {
    const { beats, activity } = setup();
    activity.noteInput();
    activity.stop();
    activity.noteInput();
    vi.advanceTimersByTime(5 * MIN);
    expect(beats).toEqual([]);
  });
});

describe("block tracker", () => {
  it("emits reached once per view per block, and completed once", () => {
    const out: unknown[] = [];
    const blocks = createBlockTracker({ emit: (verb, payload, object) => out.push([verb, payload, object]) });
    blocks.reached("20000000-0000-4000-8000-000000000001", "v2");
    blocks.reached("20000000-0000-4000-8000-000000000001", "v2");
    blocks.reached("20000000-0000-4000-8000-000000000002");
    blocks.completed("20000000-0000-4000-8000-000000000001", "seen", "v2");
    blocks.completed("20000000-0000-4000-8000-000000000001", "answered", "v2");
    expect(out).toEqual([
      ["reached", { block_id: "20000000-0000-4000-8000-000000000001" }, { kind: "block", ref: "20000000-0000-4000-8000-000000000001", version: "v2" }],
      ["reached", { block_id: "20000000-0000-4000-8000-000000000002" }, { kind: "block", ref: "20000000-0000-4000-8000-000000000002" }],
      ["block_completed", { block_id: "20000000-0000-4000-8000-000000000001", how: "seen" }, { kind: "block", ref: "20000000-0000-4000-8000-000000000001", version: "v2" }],
    ]);
    blocks.reset(); // a new view
    blocks.reached("20000000-0000-4000-8000-000000000001", "v2");
    expect(out).toHaveLength(4);
  });
});
