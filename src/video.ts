// Turns a player's events into the video verbs. Pure: it knows nothing about
// Vimeo or the DOM. A player is anything that can report the events below.
//
// A `video_segment` says which seconds were played, at what rate: from, to,
// rate. A segment closes on pause, seek, rate change, a hidden tab and every
// 30 seconds, and its ends are always positions the PLAYER reported. The
// 30-second timer only decides when to close; it never works out a position.
// Watching the same range twice gives two segments: nothing is merged here.
//
// Buffering: a player waiting for data is still "playing" to the person, but
// nothing is being watched. After `stallMs` (10 seconds) of waiting with no
// progress, the open segment closes and the activity rule is told playback
// stopped, with no verb. Playback counts again when the player says it has
// data or the playhead moves on in the ordinary way. So a stalled video cannot
// hold `playing` on: active time stays a lower bound.
import type { Clock } from "./clock";
import type { Verb } from "./contract";

/** What a player reports. Positions are seconds into the video. */
export type PlayerEvent =
  | { type: "play"; position: number }
  | { type: "pause"; position: number }
  | { type: "ended"; position: number }
  /** The playhead moved in the ordinary way. Players send this a few times a second. */
  | { type: "time"; position: number }
  /** A jump finished. `from` is where it left, when the player knows. */
  | { type: "seeked"; position: number; from?: number }
  | { type: "rate"; rate: number }
  /** The player is waiting for data (HTML5 `waiting` or `stalled`, Vimeo `bufferstart`). */
  | { type: "buffering" }
  /** It has data again (HTML5 `playing`, Vimeo `bufferend`). */
  | { type: "buffered" }
  /**
   * Playback stopped without the person stopping it: the player was removed
   * from the page or its video replaced. Closes the open segment and sends no
   * verb, since nobody pressed pause.
   */
  | { type: "stopped"; position: number }
  /** Where the player is when tracking starts. Emits nothing unless it is already playing. */
  | { type: "state"; position: number; rate: number; playing: boolean };

/** The abstract player: subscribe to its events, get back a way to stop. */
export interface PlayerSource {
  subscribe(listener: (event: PlayerEvent) => void): () => void;
}

export interface VideoTrackerOptions {
  emit: (verb: Verb, payload: Record<string, unknown>) => void;
  clock: Clock;
  /** Told when playback starts and stops, for the activity rule. */
  onPlayingChange?: (playing: boolean) => void;
  /** Default 30 seconds. */
  tickMs?: number;
  /** How long a player may wait for data before it stops counting as playing. Default 10 seconds. */
  stallMs?: number;
}

export interface VideoTracker {
  handle(event: PlayerEvent): void;
  /** Close the open segment and record nothing until `resume` (tab hidden, or no view open). */
  suspend(): void;
  resume(): void;
  /** Close the open segment and carry straight on with a new one. */
  checkpoint(): void;
  /** Close the open segment for good. */
  stop(): void;
}

// A playhead that moves back, or further forward than the time that has
// passed allows, has jumped, whether or not the player said so yet.
const BACK_SLACK = 0.5;
const FORWARD_SLACK = 1.5;
// How long a jump we noticed waits for the player's own `seeked`.
const JUMP_MEMORY_MS = 2000;

const round = (n: number): number => Math.round(n * 100) / 100;

export function createVideoTracker(options: VideoTrackerOptions): VideoTracker {
  const { emit, clock } = options;
  const tickMs = options.tickMs ?? 30_000;
  const stallMs = options.stallMs ?? 10_000;

  let playing = false; // as the person sees it: pressed play and not yet paused or ended
  let stalled = false; // playing, but waited too long for data: no segment, not active
  let suspended = false;
  let rate = 1;
  let pos = 0; // the last position the player reported
  let posAt = 0; // and when
  let segFrom: number | null = null;
  let jump: { from: number; at: number } | null = null;
  let timer: unknown;
  let stallTimer: unknown;

  function setPos(position: number): void {
    pos = position;
    posAt = clock.mono();
  }

  function open(at: number): void {
    segFrom = at;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = clock.setTimeout(() => {
      timer = undefined;
      checkpoint();
    }, tickMs);
  }

  function close(at: number): void {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (segFrom === null) return;
    const from = round(segFrom);
    const to = round(at);
    segFrom = null;
    if (to > from) emit("video_segment", { from, to, rate });
  }

  function checkpoint(): void {
    if (segFrom === null) return;
    const from = segFrom;
    close(pos);
    open(pos > from ? pos : from);
  }

  function clearStall(): void {
    if (stallTimer !== undefined) clock.clearTimeout(stallTimer);
    stallTimer = undefined;
  }

  /** The player is waiting for data: if it is still waiting after `stallMs`, stop counting. */
  function buffering(): void {
    if (!playing || stalled || stallTimer !== undefined) return;
    stallTimer = clock.setTimeout(() => {
      stallTimer = undefined;
      if (!playing || stalled) return;
      stalled = true;
      close(pos); // at the last position the player reported: the seconds actually played
      options.onPlayingChange?.(false);
    }, stallMs);
  }

  /** Data again, or the playhead moved on: cancel a pending stall, or count again after one. */
  function unstall(): void {
    clearStall();
    if (!stalled) return;
    stalled = false;
    if (!suspended) open(pos);
    options.onPlayingChange?.(true);
  }

  function stopPlaying(position: number, verb: Verb | null): void {
    if (!playing) return;
    const wasStalled = stalled;
    playing = false;
    stalled = false;
    clearStall();
    close(position);
    setPos(position);
    // video_ended carries its position only; the others carry the rate too.
    if (verb === "video_ended") emit(verb, { position: round(position) });
    else if (verb) emit(verb, { position: round(position), rate });
    if (!wasStalled) options.onPlayingChange?.(false);
  }

  function startPlaying(position: number, announce: boolean): void {
    if (playing) return;
    playing = true;
    jump = null;
    setPos(position);
    if (announce) emit("video_played", { position: round(position), rate });
    if (!suspended) open(position);
    options.onPlayingChange?.(true);
  }

  function time(position: number): void {
    const now = clock.mono();
    const jumped = playing
      ? position < pos - BACK_SLACK || position > pos + ((now - posAt) / 1000) * rate + FORWARD_SLACK
      : Math.abs(position - pos) > BACK_SLACK;
    if (jumped) {
      jump = { from: pos, at: now };
      if (segFrom !== null) {
        close(pos);
        open(position);
      }
    }
    const progressed = playing && !jumped && position > pos;
    setPos(position);
    if (progressed) unstall();
  }

  function seeked(to: number, from: number | undefined): void {
    const noticed = jump !== null && clock.mono() - jump.at <= JUMP_MEMORY_MS ? jump : null;
    jump = null;
    const left = from ?? noticed?.from ?? pos;
    if (!noticed) {
      // The player told us before the playhead showed it: split the segment here.
      if (segFrom !== null) {
        close(left);
        open(to);
      }
      setPos(to);
    }
    emit("video_seeked", { position: round(to), from_position: round(left), rate });
  }

  function setRate(next: number): void {
    if (!Number.isFinite(next) || next <= 0 || next === rate) return;
    if (segFrom !== null) {
      close(pos); // the seconds so far were played at the old rate
      rate = next;
      open(pos);
    } else {
      rate = next;
    }
    emit("video_rate", { position: round(pos), rate });
  }

  return {
    handle(event) {
      if (event.type === "buffering") return buffering();
      if (event.type === "buffered") return unstall();
      if (event.type !== "rate" && !Number.isFinite(event.position)) return;
      switch (event.type) {
        case "play": return startPlaying(event.position, true);
        case "pause": return stopPlaying(event.position, "video_paused");
        case "ended": return stopPlaying(event.position, "video_ended");
        case "time": return time(event.position);
        case "seeked": return seeked(event.position, event.from);
        case "rate": return setRate(event.rate);
        case "stopped": return stopPlaying(event.position, null);
        case "state":
          if (Number.isFinite(event.rate) && event.rate > 0 && segFrom === null) rate = event.rate;
          if (event.playing) startPlaying(event.position, false);
          else if (!playing) setPos(event.position);
          return;
      }
    },
    suspend() {
      if (suspended) return;
      suspended = true;
      close(pos);
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      if (playing && !stalled) open(pos);
    },
    checkpoint,
    stop() {
      stopPlaying(pos, null);
    },
  };
}

/** Feeds a player's events to a tracker. Returns a function that stops listening. */
export function connectPlayer(tracker: VideoTracker, source: PlayerSource): () => void {
  return source.subscribe((event) => tracker.handle(event));
}
