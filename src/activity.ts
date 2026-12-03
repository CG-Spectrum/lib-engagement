// The signals for active-time rule v1. Pure.
//
// The rule: a moment counts as active when the tab is visible AND there was
// input, scrolling or playback in the last 60 seconds. A video that is playing
// counts without input. The SERVER applies the rule and stores active minutes
// rather than heartbeats; the browser only reports signals.
//
// What is sent: one `active` event every 15 seconds while the tab is visible,
// carrying three flags (input, scrolled, playing), and only when at least one
// flag is true. A heartbeat with every flag false cannot make a minute active
// under the rule, so it is not sent.
//
// There is NO cap on playback: a playing video counts for as long as it
// plays, and a heartbeat goes out for every 15 seconds of it. The only thing
// 30 minutes does here is housekeeping: after 30 minutes with no signal at all
// (no input, no scrolling, nothing playing, so no heartbeat could have been
// sent for 29 of them) the timer stops until the next signal.
//
// ⛔ This module is told THAT there was input or scrolling, never what it was.
import type { Clock } from "./clock";

export interface ActivityFlags {
  input: boolean;
  scrolled: boolean;
  playing: boolean;
}

export interface ActivityOptions {
  /** Called with the flags for one heartbeat that has a signal. */
  emit: (flags: ActivityFlags) => void;
  clock: Clock;
  /** Default 15 seconds. */
  heartbeatMs?: number;
  /** Default 60 seconds. */
  windowMs?: number;
  /** Default 30 minutes. */
  idleStopMs?: number;
}

export interface ActivityTracker {
  /** A view opened: heartbeats may run. */
  start(): void;
  /** The view ended: no heartbeats. */
  stop(): void;
  setVisible(visible: boolean): void;
  noteInput(): void;
  noteScroll(): void;
  /** A player started or stopped playing. `key` tells players apart. */
  setPlaying(key: unknown, playing: boolean): void;
  /** True while the heartbeat timer is set. */
  running(): boolean;
}

export function createActivityTracker(options: ActivityOptions): ActivityTracker {
  const { emit, clock } = options;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const windowMs = options.windowMs ?? 60_000;
  const idleStopMs = options.idleStopMs ?? 30 * 60_000;

  const NEVER = Number.NEGATIVE_INFINITY;
  let started = false;
  let visible = true;
  let lastInput = NEVER;
  let lastScroll = NEVER;
  let lastPlayback = NEVER; // when the last player stopped
  let idleFrom = 0; // the idle clock starts when the view opens
  const playing = new Set<unknown>();
  let timer: unknown;

  const within = (at: number, now: number): boolean => now - at <= windowMs;
  const lastSignal = (now: number): number => (playing.size > 0 ? now : Math.max(lastInput, lastScroll, lastPlayback, idleFrom));

  function disarm(): void {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  }

  function arm(): void {
    if (timer !== undefined || !started || !visible) return;
    if (clock.mono() - lastSignal(clock.mono()) >= idleStopMs) return; // stopped until the next signal
    timer = clock.setTimeout(tick, heartbeatMs);
  }

  function tick(): void {
    timer = undefined;
    const now = clock.mono();
    const flags: ActivityFlags = {
      input: within(lastInput, now),
      scrolled: within(lastScroll, now),
      playing: playing.size > 0 || within(lastPlayback, now),
    };
    if (flags.input || flags.scrolled || flags.playing) emit(flags);
    arm();
  }

  return {
    start() {
      started = true;
      idleFrom = clock.mono();
      arm();
    },
    stop() {
      started = false;
      disarm();
    },
    setVisible(next) {
      if (next === visible) return;
      visible = next;
      if (next) arm();
      else disarm();
    },
    noteInput() {
      lastInput = clock.mono();
      arm();
    },
    noteScroll() {
      lastScroll = clock.mono();
      arm();
    },
    setPlaying(key, isPlaying) {
      if (isPlaying) playing.add(key);
      else if (playing.delete(key)) lastPlayback = clock.mono();
      arm();
    },
    running: () => timer !== undefined,
  };
}
