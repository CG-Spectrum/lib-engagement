// Helpers for the tests. Not exported from the package.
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

/** A `send` that records every call and answers from a script (default: ok). */
export function fakeSend(script: SendResult[] = []): { send: Send; calls: { events: WireEvent[]; keepalive: boolean }[] } {
  const calls: { events: WireEvent[]; keepalive: boolean }[] = [];
  const send: Send = async (events, { keepalive }) => {
    calls.push({ events: [...events], keepalive });
    return script.shift() ?? { kind: "ok", accepted: events.length, duplicate: 0, inactive: 0, rejected: {} };
  };
  return { send, calls };
}
