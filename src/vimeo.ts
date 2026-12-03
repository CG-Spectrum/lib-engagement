// The Vimeo adapter: a Vimeo Player SDK object as a PlayerSource.
//
// The SDK is NOT a dependency of this package. The host app creates the
// player (`new Player(iframe)` from `@vimeo/player`) and passes it in; it is
// typed here by shape, by the few methods used.
//
// ⚠️ UNVERIFIED: whether these events still fire when the embed carries
// Vimeo's `dnt=1` option (our lesson pages set it). Nothing here can tell. It has
// to be tested in a real page, on a real embed, before any report relies on
// video data.
import type { PlayerEvent, PlayerSource } from "./video";

/** The part of a Vimeo player this adapter uses. */
export interface VimeoPlayerLike {
  on(event: string, callback: (data: any) => void): void;
  off(event: string, callback?: (data: any) => void): void;
  getPaused?(): Promise<boolean>;
  getCurrentTime?(): Promise<number>;
  getPlaybackRate?(): Promise<number>;
}

export function vimeoSource(player: VimeoPlayerLike): PlayerSource {
  return {
    subscribe(listener) {
      let live = true;
      const send = (event: PlayerEvent): void => {
        if (live) listener(event);
      };
      const at = (type: "play" | "pause" | "ended" | "time" | "seeked") => (data: { seconds?: unknown } | undefined) => {
        if (typeof data?.seconds === "number") send({ type, position: data.seconds });
      };
      const handlers: Record<string, (data: any) => void> = {
        play: at("play"),
        pause: at("pause"),
        ended: at("ended"),
        timeupdate: at("time"),
        seeked: at("seeked"),
        // Waiting for data, and data again. The tracker stops counting a
        // video that waits more than 10 seconds (see ./video).
        bufferstart: () => send({ type: "buffering" }),
        bufferend: () => send({ type: "buffered" }),
        playbackratechange: (data: { playbackRate?: unknown } | undefined) => {
          if (typeof data?.playbackRate === "number") send({ type: "rate", rate: data.playbackRate });
        },
      };
      for (const [name, handler] of Object.entries(handlers)) player.on(name, handler);

      // Where the player already is: its rate, and whether it is playing.
      if (player.getPaused && player.getCurrentTime && player.getPlaybackRate) {
        Promise.all([player.getPaused(), player.getCurrentTime(), player.getPlaybackRate()])
          .then(([paused, position, rate]) => send({ type: "state", position, rate, playing: !paused }))
          .catch(() => { /* the player was removed, or would not say */ });
      }

      return () => {
        live = false;
        for (const [name, handler] of Object.entries(handlers)) player.off(name, handler);
      };
    },
  };
}
