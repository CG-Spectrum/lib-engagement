// The emitter: the one object a host app holds. It joins the queue, the view,
// the activity rule, blocks and video. No DOM here: the browser bindings
// (./browser) call setVisible, noteInput, noteScroll and pageHide.
//
// ⛔ No cookie written, no localStorage, no call to any origin but the app's
// own, no token in page script, no person in any event.
import { createActivityTracker } from "./activity";
import { createBlockTracker } from "./blocks";
import { systemClock, type Clock } from "./clock";
import { SURFACES, type BlockCompletedHow, type ObjectRef, type Surface, type Verb } from "./contract";
import { buildEvent, randomUuid } from "./envelope";
import { createQueue, type QueueOptions, type QueueStats, type Send } from "./queue";
import { createTransport, isSameOriginPath } from "./transport";
import { connectPlayer, createVideoTracker, type PlayerSource, type VideoTracker } from "./video";
import { createViewTracker } from "./view";

export interface EmitterOptions {
  /**
   * The path on the app's OWN origin that events are posted to, for example
   * `/api/engagement`. The app's server forwards them (see ./server). It must
   * be a path: an address on another origin is refused.
   */
  path: string;
  /**
   * Which app this is. NOT sent: the records endpoint works the surface out
   * from the app's token. Kept so a wrong value fails here.
   */
  surface: Surface;
  /** False switches the emitter off. Default true. */
  enabled?: boolean;
  /** True when a member of staff is previewing ("see what this student sees", an author preview). Emits nothing. */
  staffPreview?: boolean;
  /**
   * Honour the browser's Do Not Track and Global Privacy Control signals by
   * switching off. Default FALSE: the owner has not ruled on this.
   */
  honourPrivacySignals?: boolean;
  /**
   * Keep recording video segments while the tab is hidden (a lecture playing
   * in a background tab). Default false: a hidden tab closes the segment and
   * nothing is recorded until the tab is seen again, as active time requires.
   */
  recordHiddenPlayback?: boolean;
  /** Heartbeat spacing. Default 15 seconds (rule active_time v1). */
  heartbeatMs?: number;
  /** Queue settings: see QueueOptions. */
  queue?: Omit<QueueOptions, "send" | "clock">;
  /** FOR TESTS ONLY: replaces the transport. An app must not use it to send events anywhere else. */
  send?: Send;
  // For tests.
  clock?: Clock;
  uuid?: () => string;
  navigator?: { doNotTrack?: unknown; globalPrivacyControl?: unknown };
}

export type OffReason = "disabled" | "staff_preview" | "privacy_signal" | "no_random_source" | "bad_options";

export interface EmitterStats extends QueueStats {
  /** Events not built, by reason. `no_view` means an event arrived with no view open. */
  invalid: Record<string, number>;
}

export interface VideoHandle {
  /** Close the open segment and stop listening to the player. */
  stop(): void;
}

export interface Emitter {
  /** False when an off switch applies. Every method is then a no-op. */
  readonly enabled: boolean;
  readonly offReason: OffReason | null;
  readonly surface: Surface;
  /** Start a view of a lesson or page. Ends the view before it. Returns the view_id, or null when off. */
  startView(object: ObjectRef, options?: { referrerViewId?: string }): string | null;
  /** End the view: emits `left`. */
  endView(): void;
  /** Start a new view of the object last viewed (a page restored from the back-forward cache). */
  resumeView(): string | null;
  setVisible(visible: boolean): void;
  /** There was input. That is all this is told. */
  noteInput(): void;
  /** There was scrolling. */
  noteScroll(): void;
  reached(blockId: string, version?: string): void;
  blockCompleted(blockId: string, how: BlockCompletedHow, version?: string): void;
  interacted(blockId: string, kind: string, version?: string): void;
  /**
   * An outbound link was opened. Only http and https links are recorded, and
   * of those only the host name and, when it is plainly a word (letters and
   * hyphens, at most 32), the FIRST path segment; otherwise the path is `/`.
   * Never the rest of the path, the query or the fragment, and never a
   * segment that could be a token, a number or an id. Any other kind of link
   * (mailto, tel, data, javascript, blob, file, an app's own scheme) sends
   * nothing.
   */
  openedLink(url: string): void;
  /** Track a video through its player. */
  trackVideo(source: PlayerSource, video: { ref: string; version?: string }): VideoHandle;
  flush(options?: { keepalive?: boolean }): Promise<void>;
  /** The page is going away: end the view and send by beacon. */
  pageHide(): void;
  stats(): EmitterStats;
  /** Stop for good: end the view, send what is waiting, stop every timer. */
  stop(): void;
}

/** True when the browser carries a Do Not Track or Global Privacy Control signal. */
export function privacySignalSet(nav: { doNotTrack?: unknown; globalPrivacyControl?: unknown } | undefined): boolean {
  if (!nav) return false;
  return nav.doNotTrack === "1" || nav.doNotTrack === "yes" || nav.globalPrivacyControl === true;
}

const EMPTY_STATS: EmitterStats = {
  queued: 0, sent: 0, accepted: 0, duplicate: 0, inactive: 0, rejected: {}, dropped: { attention: 0, record: 0 },
  refused: 0, failures: 0, halted: null, invalid: {},
};

function offEmitter(surface: Surface, offReason: OffReason): Emitter {
  const nothing = (): void => {};
  return {
    enabled: false, offReason, surface,
    startView: () => null, endView: nothing, resumeView: () => null, setVisible: nothing,
    noteInput: nothing, noteScroll: nothing, reached: nothing, blockCompleted: nothing, interacted: nothing,
    openedLink: nothing, trackVideo: () => ({ stop: nothing }),
    flush: () => Promise.resolve(), pageHide: nothing,
    stats: () => ({ ...EMPTY_STATS, rejected: {}, dropped: { attention: 0, record: 0 }, invalid: {} }),
    stop: nothing,
  };
}

// A host name as the URL parser writes it: lower case, ASCII. No port, no address in brackets.
// The store's own rule (field_fits, 'host'), label by label: each label 1 to 63
// letters, digits and hyphens, starting and ending with a letter or digit, so
// `a..b`, `-a.example`, `a-.example` and a 64-character label are refused here
// rather than sent and refused by the store as `bad_payload`. The URL parser
// accepts all of those. 253 characters in all, the longest a DNS name can be.
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const SAFE_HOST = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);
const MAX_HOST_CHARS = 253;
function isSafeHost(host: string): boolean {
  return host.length <= MAX_HOST_CHARS && SAFE_HOST.test(host);
}
// A path segment that is plainly a word. Anything else could be a token.
const SAFE_SEGMENT = /^[A-Za-z-]{1,32}$/;

export function createEmitter(options: EmitterOptions): Emitter {
  const surface = options.surface;
  // The off switches. Nothing is built, no timer is set, nothing is sent.
  if (options.enabled === false) return offEmitter(surface, "disabled");
  if (options.staffPreview === true) return offEmitter(surface, "staff_preview");
  if (options.honourPrivacySignals === true
    && privacySignalSet(options.navigator ?? (globalThis as { navigator?: EmitterOptions["navigator"] }).navigator)) {
    return offEmitter(surface, "privacy_signal");
  }
  if (!(SURFACES as readonly string[]).includes(surface) || (!options.send && !isSameOriginPath(options.path))) {
    return offEmitter(surface, "bad_options");
  }
  const uuid = options.uuid ?? randomUuid;
  try {
    uuid();
  } catch {
    return offEmitter(surface, "no_random_source"); // event ids must not be guessable or repeat
  }

  const clock = options.clock ?? systemClock;
  const send = options.send ?? createTransport({ path: options.path });
  const queue = createQueue({ ...options.queue, send, clock });
  const invalid: Record<string, number> = {};
  const miss = (reason: string): void => {
    invalid[reason] = (invalid[reason] ?? 0) + 1;
  };

  let visible = true;
  let stopped = false;

  function emitFor(viewId: string, verb: Verb, payload: Record<string, unknown>, object: ObjectRef | undefined): void {
    const built = buildEvent({ verb, viewId, object, payload, occurredAt: clock.now() }, uuid);
    if (built.ok) queue.enqueue(built.event);
    else miss(built.reason);
  }

  const views = createViewTracker({ clock, uuid, emit: (view, verb, payload) => emitFor(view.id, verb, payload, view.object) });

  /** An event inside the open view. With no object of its own it is about the view's object. */
  function emit(verb: Verb, payload: Record<string, unknown>, object?: ObjectRef): void {
    if (stopped) return;
    const view = views.current();
    if (!view) return miss("no_view");
    emitFor(view.id, verb, payload, object ?? view.object);
  }

  const activity = createActivityTracker({
    clock,
    heartbeatMs: options.heartbeatMs,
    emit: (flags) => emit("active", { ...flags }),
  });
  const blocks = createBlockTracker({ emit });
  const videos = new Set<VideoTracker>();

  /** Video is recorded only inside a view and, unless the host says otherwise, a visible tab. */
  function syncVideos(): void {
    const record = views.current() !== null && (visible || options.recordHiddenPlayback === true);
    for (const video of videos) {
      if (record) video.resume();
      else video.suspend();
    }
  }

  function endView(): void {
    if (!views.current()) return;
    for (const video of videos) video.suspend(); // closes open segments while the view can still carry them
    activity.stop();
    views.end();
  }

  function startView(object: ObjectRef, opts?: { referrerViewId?: string }): string | null {
    if (stopped) return null;
    endView();
    blocks.reset();
    const id = views.start(object, opts);
    views.setVisible(visible);
    activity.start();
    syncVideos();
    return id;
  }

  return {
    enabled: true,
    offReason: null,
    surface,
    startView,
    endView,
    resumeView() {
      const last = views.last();
      if (!last || views.current()) return views.current()?.id ?? null;
      return startView(last.object, { referrerViewId: last.id });
    },
    setVisible(next) {
      if (next === visible) return;
      visible = next;
      // A hidden tab may never come back: close segments and send now, by beacon.
      if (!next) for (const video of videos) video.checkpoint();
      syncVideos();
      views.setVisible(next);
      activity.setVisible(next);
      if (!next) void queue.flush({ keepalive: true });
    },
    noteInput: () => activity.noteInput(),
    noteScroll: () => activity.noteScroll(),
    reached: (blockId, version) => blocks.reached(blockId, version),
    blockCompleted: (blockId, how, version) => blocks.completed(blockId, how, version),
    interacted(blockId, kind, version) {
      emit("interacted", { block_id: blockId, kind }, { kind: "block", ref: blockId, ...(version ? { version } : {}) });
    },
    openedLink(url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return miss("bad_link");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return; // nothing is sent, nothing is counted
      const host = parsed.hostname;
      if (!isSafeHost(host)) return miss("bad_link");
      const first = parsed.pathname.split("/")[1] ?? "";
      emit("opened_link", { host, path: SAFE_SEGMENT.test(first) ? `/${first}` : "/" });
    },
    trackVideo(source, video) {
      const object: ObjectRef = { kind: "video", ref: video.ref, ...(video.version ? { version: video.version } : {}) };
      const tracker: VideoTracker = createVideoTracker({
        clock,
        emit: (verb, payload) => emit(verb, payload, object),
        onPlayingChange: (playing) => activity.setPlaying(tracker, playing),
      });
      if (!(views.current() !== null && (visible || options.recordHiddenPlayback === true))) tracker.suspend();
      videos.add(tracker);
      const disconnect = connectPlayer(tracker, source);
      return {
        stop() {
          disconnect();
          tracker.stop();
          videos.delete(tracker);
        },
      };
    },
    flush: (opts) => queue.flush(opts),
    pageHide() {
      endView();
      void queue.flush({ keepalive: true });
    },
    stats: () => ({ ...queue.stats(), invalid: { ...invalid } }),
    stop() {
      if (stopped) return;
      endView();
      stopped = true;
      for (const video of videos) video.stop();
      void queue.flush({ keepalive: true });
      queue.stop();
    },
  };
}
