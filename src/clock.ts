// Time and timers, passed in so the core can be tested without waiting.
//
// Two clocks, for two jobs:
// - `now()` is the wall clock. It is used ONLY to stamp an event's
//   `occurred_at`.
// - `mono()` is a monotonic clock (performance.now). Every duration is measured
//   with it: seconds visible, the 60-second activity window, the playhead
//   checks. It does not jump when the system clock is corrected, and on most
//   systems it does not run while the machine is asleep, so a laptop left
//   closed does not add hours to time visible.

export interface Clock {
  /** Wall-clock milliseconds since the epoch. For `occurred_at` only. */
  now(): number;
  /** Monotonic milliseconds from an arbitrary start. For every duration. */
  mono(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  mono: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
