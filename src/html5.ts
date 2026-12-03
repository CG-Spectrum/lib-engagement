// The HTML5 adapter: a native `<video>` element as a PlayerSource.
//
// It turns the element's media events into the same player events the Vimeo
// adapter produces, so the tracker (./video) and the emitter treat both alike:
// the same verbs, the same segments, the same `playing` flag for active time,
// and the same hidden-tab rule (the emitter's, not this file's).
//
// ⛔ It reads the element's playback state (position, rate, paused, ended,
// muted, volume, autoplay, whether it is in the page) and its two
// `data-cgsi-video` attributes. Never `src`, `currentSrc`, `poster`, a
// `<source>` child or any other URL. The video is named by the lineage id the
// host gives, as with Vimeo.
import { OBJECT_VERSION, UUID } from "./contract";
import type { Emitter, VideoHandle } from "./emitter";
import type { PlayerEvent, PlayerSource } from "./video";

/** The part of an `HTMLVideoElement` this adapter uses. */
export interface VideoElementLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  readonly currentTime: number;
  readonly playbackRate: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly muted: boolean;
  readonly volume: number;
  readonly autoplay: boolean;
  readonly isConnected: boolean;
  getAttribute(name: string): string | null;
}

export interface Html5SourceOptions {
  /**
   * Count a video that started by itself with no sound (the `autoplay`
   * attribute, muted) as watched from the start. Default false: it counts
   * from the moment it is unmuted, or from a play that follows a pause (the
   * person stopped it and started it again, so they are watching, sound or
   * not). Set it for an instructional video that is meant to autoplay muted.
   */
  countMutedAutoplay?: boolean;
  /**
   * While playing, how often to check the element is still in the page, in
   * case it was removed without a `pause`. Default 5 seconds.
   */
  watchMs?: number;
}

/** The media events listened for. */
export const HTML5_EVENTS = [
  "play", "pause", "ended", "timeupdate", "seeking", "seeked", "ratechange", "volumechange", "emptied",
  "waiting", "stalled", "playing",
] as const;

export function html5Source(video: VideoElementLike, options: Html5SourceOptions = {}): PlayerSource {
  const watchMs = options.watchMs ?? 5_000;
  return {
    subscribe(listener) {
      let live = true;
      let playing = false; // as last told to the listener
      let held = false; // muted autoplay: playing, but not counted
      let unmuted = false; // sound has been on since this video was loaded
      let waiting = false; // told the tracker it is buffering, not yet that it has data
      let pausedOnce = false; // paused since this video was loaded: a play after it was chosen
      let last = 0; // the last finite position the element gave
      let seekFrom: number | null = null;
      let watch: ReturnType<typeof setTimeout> | undefined;

      const send = (event: PlayerEvent): void => {
        if (live) listener(event);
      };
      /** The element's position now, or the last good one. */
      const here = (): number => {
        const t = video.currentTime;
        if (typeof t === "number" && Number.isFinite(t)) last = t;
        return last;
      };
      const silent = (): boolean => video.muted || video.volume === 0;
      const holdsAutoplay = (): boolean => options.countMutedAutoplay !== true && !unmuted && !pausedOnce && video.autoplay && silent();

      function buffering(): void {
        if (!playing) return;
        waiting = true;
        send({ type: "buffering" });
      }
      function disarm(): void {
        if (watch !== undefined) clearTimeout(watch);
        watch = undefined;
      }
      function arm(): void {
        disarm();
        watch = setTimeout(() => {
          watch = undefined;
          if (!playing) return;
          if (!video.isConnected) stopped();
          else arm();
        }, watchMs);
      }
      function begin(): void {
        playing = true;
        arm();
        send({ type: "play", position: here() });
      }
      /** Ends playback with no verb: the element left the page or its video was replaced. */
      function stopped(): void {
        held = false;
        waiting = false;
        if (!playing) return;
        playing = false;
        disarm();
        send({ type: "stopped", position: last });
      }
      function halt(type: "pause" | "ended"): void {
        held = false;
        waiting = false;
        if (!playing) return;
        playing = false;
        disarm();
        send({ type, position: here() });
      }

      const handlers: Record<(typeof HTML5_EVENTS)[number], () => void> = {
        play() {
          if (playing) return;
          if (holdsAutoplay()) {
            held = true;
            return;
          }
          begin();
        },
        // At the end a browser sends `pause` and then `ended`; `ended` is
        // already true at the `pause`, so that is sent as the end.
        pause() {
          if (!video.isConnected) return stopped(); // removed from the page: the browser paused it, nobody else
          if (!video.ended) pausedOnce = true;
          halt(video.ended ? "ended" : "pause");
        },
        // An `ended` with no `pause` before it (older browsers) is the end too.
        ended: () => halt("ended"),
        timeupdate() {
          const position = here();
          if (!video.isConnected) return stopped();
          if (!held) send({ type: "time", position });
        },
        // `currentTime` already holds the new position at `seeking`, so the
        // position it left is the last one seen before it.
        seeking() {
          if (seekFrom === null) seekFrom = last;
        },
        seeked() {
          const from = seekFrom;
          seekFrom = null;
          send(from === null ? { type: "seeked", position: here() } : { type: "seeked", position: here(), from });
        },
        ratechange() {
          send({ type: "rate", rate: video.playbackRate });
        },
        volumechange() {
          if (silent()) return;
          unmuted = true;
          if (held && !video.paused) {
            held = false;
            begin();
          }
        },
        // The element was reset: a new src, or load() called again. Whatever
        // played before ends here, at the last position it reached.
        emptied() {
          stopped();
          unmuted = false;
          pausedOnce = false;
          seekFrom = null;
        },
        // Waiting for data, and data again. The tracker decides when a wait
        // is long enough to stop counting (./video). A held video is not
        // counted anyway, so it says nothing.
        waiting: () => buffering(),
        stalled: () => buffering(),
        playing() {
          if (!waiting) return;
          waiting = false;
          if (playing) send({ type: "buffered" });
        },
      };
      for (const name of HTML5_EVENTS) video.addEventListener(name, handlers[name]);

      // Where the element already is.
      const position = here();
      if (!video.paused && !video.ended && video.isConnected) {
        if (holdsAutoplay()) held = true;
        else {
          playing = true;
          arm();
        }
      }
      send({ type: "state", position, rate: video.playbackRate, playing });

      return () => {
        live = false;
        disarm();
        for (const name of HTML5_EVENTS) video.removeEventListener(name, handlers[name]);
      };
    },
  };
}

/** The attribute holding a video's lineage id. */
export const VIDEO_ATTR = "data-cgsi-video";
/** The attribute holding the video's content version. */
export const VIDEO_VERSION_ATTR = "data-cgsi-video-version";

export interface TrackHtml5VideoOptions extends Html5SourceOptions {
  /** The video's lineage id. Default: the element's `data-cgsi-video`. */
  ref?: string;
  /** Its version. Default: `data-cgsi-video-version`, when the ref is read from the element. */
  version?: string;
}

/**
 * Tracks a `<video>` element through the emitter.
 *
 * The video is named by `options.ref`, or else by the element's
 * `data-cgsi-video` attribute. It must be a UUID (the video's lineage id).
 * With no valid ref, or a version the store would refuse, nothing is tracked.
 *
 * When the element is reset (a new src, or `load()`), what played before is
 * closed against the old ref. A ref read from the attribute is then read again,
 * so a host that changes the src and the attribute together carries straight
 * on. A ref passed in named the old video, so tracking stops: call this again
 * with the new one.
 */
export function trackHtml5Video(emitter: Emitter, video: VideoElementLike, options: TrackHtml5VideoOptions = {}): VideoHandle {
  if (!emitter.enabled) return { stop() {} };
  const given = options.ref !== undefined;
  let handle: VideoHandle | null = null;
  let stoppedForGood = false;

  function start(): void {
    const ref = given ? options.ref : video.getAttribute(VIDEO_ATTR);
    // A lineage id is a UUID, as the emitter and the store require. Anything
    // else (a slug, a URL, a typo) is not tracked at all, rather than sent and
    // refused event by event.
    if (typeof ref !== "string" || !UUID.test(ref)) return;
    const version = given ? options.version : video.getAttribute(VIDEO_VERSION_ATTR) ?? undefined;
    if (version !== undefined && version !== "" && !OBJECT_VERSION.test(version)) return;
    handle = emitter.trackVideo(html5Source(video, options), { ref, ...(version ? { version } : {}) });
  }
  const onEmptied = (): void => {
    handle?.stop();
    handle = null;
    if (!given && !stoppedForGood) start();
  };

  video.addEventListener("emptied", onEmptied); // before the source's own, so the old tracker closes first
  start();
  return {
    stop() {
      stoppedForGood = true;
      video.removeEventListener("emptied", onEmptied);
      handle?.stop();
      handle = null;
    },
  };
}
