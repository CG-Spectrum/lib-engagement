// Helpers for the tests. Not exported from the package.
import type { Clock } from "./clock";
import type { WireEvent } from "./contract";
import type { Send, SendResult } from "./queue";

let n = 0;
/** Predictable UUIDs: 00000000-0000-4000-8000-000000000001, and so on. */
export const countingUuid = (): (() => string) => () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

export const VIEW = "11111111-1111-4111-8111-111111111111";

export function event(verb: WireEvent["verb"], id: number): WireEvent {
  return {
    event_id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    occurred_at: "2026-12-02T00:00:00.000Z", verb, view_id: VIEW, payload: {}, contract_version: "1.0",
  };
}

/**
 * A hand-driven clock: no real or fake timers, so a test that uses it does not
 * depend on the runtime's. `advance` runs every timer due, in order, at its
 * own time. `now()` is a fixed date plus the time advanced.
 */
export function manualClock(): { clock: Clock; advance: (ms: number) => void; pending: () => number } {
  let t = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: Clock = {
    now: () => Date.UTC(2026, 11, 2) + t,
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

/** A `send` that records every call and answers from a script (default: ok). */
export function fakeSend(script: SendResult[] = []): { send: Send; calls: { events: WireEvent[]; keepalive: boolean }[] } {
  const calls: { events: WireEvent[]; keepalive: boolean }[] = [];
  const send: Send = async (events, { keepalive }) => {
    calls.push({ events: [...events], keepalive });
    return script.shift() ?? { kind: "ok", accepted: events.length, duplicate: 0, inactive: 0, rejected: {} };
  };
  return { send, calls };
}
