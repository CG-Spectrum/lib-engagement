import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueue } from "./queue";
import { event, fakeSend } from "./testing";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const ids = (events: { event_id: string }[]) => events.map((e) => Number(e.event_id.slice(-12)));

describe("batching", () => {
  it("sends on the interval, not before, and not at all when empty", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send, flushMs: 10_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(0);
    q.enqueue(event("viewed", 1));
    q.enqueue(event("reached", 2));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    expect(ids(calls[0]!.events)).toEqual([1, 2]);
    expect(q.stats()).toMatchObject({ queued: 0, sent: 2, accepted: 2 });
  });

  it("flushes on demand", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send });
    q.enqueue(event("viewed", 1));
    await q.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keepalive).toBe(false);
  });

  it("never puts more than 100 events in a call, even when asked to", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send, maxBatch: 5000, maxBatchBytes: 10_000_000, maxEventsPerMinute: 5000 });
    for (let i = 1; i <= 120; i++) q.enqueue(event("reached", i));
    await q.flush();
    expect(calls.map((c) => c.events.length)).toEqual([100, 20]); // 120 a minute is the ceiling whatever is asked
  });

  it("never sends more than 100 events in any 60 seconds, and catches up when the minute has passed", async () => {
    const sentAt: { at: number; n: number }[] = [];
    const start = Date.now();
    const q = createQueue({
      send: async (events) => { sentAt.push({ at: Date.now() - start, n: events.length }); return { kind: "ok", accepted: events.length, duplicate: 0, inactive: 0, rejected: {} }; },
    });
    for (let i = 1; i <= 250; i++) q.enqueue(event("reached", i));
    await q.flush();
    await q.flush(); // asking again does not get round it
    expect(sentAt).toEqual([{ at: 0, n: 100 }]);
    expect(q.stats().queued).toBe(150);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sentAt.map((s) => s.n)).toEqual([100, 100, 50]);
    for (let i = 0; i < sentAt.length; i++) {
      const inWindow = sentAt.filter((s) => s.at >= sentAt[i]!.at && s.at < sentAt[i]!.at + 60_000).reduce((n, s) => n + s.n, 0);
      expect(inWindow).toBeLessThanOrEqual(100);
    }
    expect(q.stats()).toMatchObject({ queued: 0, sent: 250 });
  });

  it("stays under the allowance on a closing page too", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send });
    for (let i = 1; i <= 130; i++) q.enqueue(event("reached", i));
    await q.flush({ keepalive: true });
    expect(calls.map((c) => c.events.length)).toEqual([100]);
  });

  it("keeps a call under the byte cap", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send, maxBatchBytes: 1000 });
    for (let i = 1; i <= 20; i++) q.enqueue(event("reached", i));
    await q.flush();
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(JSON.stringify(c.events).length).toBeLessThanOrEqual(1000);
    expect(calls.flatMap((c) => ids(c.events))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("halves the batch when the server says it is too large, and gives up on a single event", async () => {
    const { send, calls } = fakeSend([{ kind: "too_large" }]);
    const q = createQueue({ send });
    for (let i = 1; i <= 8; i++) q.enqueue(event("reached", i));
    await q.flush();
    expect(calls.map((c) => c.events.length)).toEqual([8, 4, 4]);

    const one = fakeSend([{ kind: "too_large" }]);
    const q2 = createQueue({ send: one.send });
    q2.enqueue(event("reached", 1));
    await q2.flush();
    expect(q2.stats()).toMatchObject({ queued: 0, refused: 1 });
  });

  it("counts what the server rejected", async () => {
    const { send } = fakeSend([{ kind: "ok", accepted: 1, duplicate: 1, inactive: 2, rejected: { bad_payload: 1 } }]);
    const q = createQueue({ send });
    for (let i = 1; i <= 5; i++) q.enqueue(event("reached", i));
    await q.flush();
    expect(q.stats()).toMatchObject({ sent: 5, accepted: 1, duplicate: 1, inactive: 2, rejected: { bad_payload: 1 } });
  });
});

describe("retry", () => {
  it("sends the same events with the same ids again, after a growing wait", async () => {
    const fail = { kind: "retry", reason: "network" } as const;
    const { send, calls } = fakeSend([fail, fail, fail]);
    const q = createQueue({ send, flushMs: 10_000, backoffMs: 2000, random: () => 0.5 });
    q.enqueue(event("viewed", 1));
    q.enqueue(event("block_completed", 2));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);
    expect(q.stats()).toMatchObject({ queued: 2, failures: 1 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); // 2 s
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4_000); // then 4 s
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1); // then 8 s, and this one lands
    expect(calls).toHaveLength(4);
    for (const c of calls) expect(c.events).toEqual(calls[0]!.events);
    expect(q.stats()).toMatchObject({ queued: 0, failures: 0, accepted: 2 });
  });

  it("waits 30 seconds by default", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send });
    q.enqueue(event("active", 1));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
  });

  it("stops for the page after three answers in a row saying the app's server token was refused", async () => {
    const no = { kind: "retry", reason: "upstream_unauthorised", retryAfterMs: 300_000 } as const;
    const { send, calls } = fakeSend([no, no, no]);
    const q = createQueue({ send, flushMs: 1000, random: () => 0.5 });
    q.enqueue(event("block_completed", 1));
    await vi.advanceTimersByTimeAsync(1000 + 2 * 300_000 - 1);
    expect(calls).toHaveLength(2); // five minutes apart, as asked
    expect(q.stats().halted).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    expect(q.stats()).toMatchObject({ halted: "upstream_unauthorised", queued: 0 });
    q.enqueue(event("viewed", 2));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(calls).toHaveLength(3);
  });

  it("counts those answers in a row only", async () => {
    const no = { kind: "retry", reason: "upstream_unauthorised" } as const;
    const { send, calls } = fakeSend([no, no, { kind: "retry", reason: "http_503" }, no, no]);
    const q = createQueue({ send, flushMs: 1000, random: () => 0.5 });
    q.enqueue(event("viewed", 1));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(calls).toHaveLength(6);
    expect(q.stats()).toMatchObject({ halted: null, accepted: 1 });
  });

  it("keeps backing off on 503 for as long as it lasts, and never gives up", async () => {
    const { send, calls } = fakeSend(Array.from({ length: 40 }, () => ({ kind: "retry", reason: "http_503" }) as const));
    const q = createQueue({ send, flushMs: 1000, random: () => 0.5 });
    q.enqueue(event("viewed", 1));
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
    expect(calls.length).toBe(41);
    expect(q.stats()).toMatchObject({ halted: null, accepted: 1, queued: 0 });
  });

  it("honours Retry-After when it is longer than the backoff, up to 15 minutes", async () => {
    const { send, calls } = fakeSend([
      { kind: "retry", reason: "http_503", retryAfterMs: 120_000 },
      { kind: "retry", reason: "http_503", retryAfterMs: 24 * 60 * 60_000 },
    ]);
    const q = createQueue({ send, flushMs: 1000, backoffMs: 2000, random: () => 0.5 });
    q.enqueue(event("viewed", 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(calls).toHaveLength(1); // the 2-second backoff has long passed; the server said 120
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3); // a day was asked for; 15 minutes is the most it waits
  });

  it("caps the wait", async () => {
    const { send, calls } = fakeSend(Array.from({ length: 30 }, () => ({ kind: "retry", reason: "network" }) as const));
    const q = createQueue({ send, flushMs: 1000, backoffMs: 2000, maxBackoffMs: 60_000, random: () => 0.5 });
    q.enqueue(event("viewed", 1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.length).toBe(before + 1);
  });

  it("treats a send that throws as a failed send", async () => {
    let n = 0;
    const q = createQueue({ send: async () => { if (n++ === 0) throw new Error("down"); return { kind: "ok", accepted: 1, duplicate: 0, inactive: 0, rejected: {} }; }, random: () => 0.5 });
    q.enqueue(event("viewed", 1));
    await q.flush();
    expect(q.stats()).toMatchObject({ queued: 1, failures: 1 });
    await q.flush();
    expect(q.stats()).toMatchObject({ queued: 0, accepted: 1 });
  });

  it("puts new events behind the ones being retried", async () => {
    const { send, calls } = fakeSend([{ kind: "retry", reason: "network" }]);
    const q = createQueue({ send });
    q.enqueue(event("viewed", 1));
    await q.flush();
    q.enqueue(event("reached", 2));
    await q.flush();
    expect(ids(calls[1]!.events)).toEqual([1, 2]);
  });

  it("drops a batch the server refuses outright, and goes quiet when told to stop", async () => {
    const { send, calls } = fakeSend([{ kind: "drop", reason: "bad_body" }, { kind: "halt", reason: "not_recorded" }]);
    const q = createQueue({ send });
    q.enqueue(event("viewed", 1));
    await q.flush();
    expect(q.stats()).toMatchObject({ queued: 0, refused: 1, halted: null });
    q.enqueue(event("viewed", 2));
    await q.flush();
    expect(q.stats().halted).toBe("not_recorded");
    q.enqueue(event("viewed", 3));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toHaveLength(2);
    expect(q.stats().queued).toBe(0);
  });
});

describe("the buffer bound", () => {
  it("drops the oldest attention event first, then the oldest record event, never a completion", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send, maxBuffer: 4 });
    q.enqueue(event("viewed", 1)); // record
    q.enqueue(event("active", 2)); // attention
    q.enqueue(event("block_completed", 3)); // completion
    q.enqueue(event("active", 4)); // attention
    q.enqueue(event("video_segment", 5)); // record: full, drops 2
    q.enqueue(event("reached", 6)); // drops 4
    q.enqueue(event("reached", 7)); // no attention left: drops 1
    expect(q.stats().dropped).toEqual({ attention: 2, record: 1 });
    await q.flush();
    expect(ids(calls[0]!.events)).toEqual([3, 5, 6, 7]);
  });

  it("holds completions past the bound and drops everything else around them", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send, maxBuffer: 2 });
    for (let i = 1; i <= 5; i++) q.enqueue(event("block_completed", i));
    q.enqueue(event("active", 6));
    q.enqueue(event("viewed", 7));
    expect(q.stats()).toMatchObject({ queued: 5, dropped: { attention: 1, record: 1 } });
    await q.flush();
    expect(ids(calls[0]!.events)).toEqual([1, 2, 3, 4, 5]);
  });

  it("applies the bound while the network is down", async () => {
    const { send } = fakeSend(Array.from({ length: 50 }, () => ({ kind: "retry", reason: "network" }) as const));
    const q = createQueue({ send, maxBuffer: 10, flushMs: 1000, random: () => 0.5 });
    for (let i = 1; i <= 40; i++) {
      q.enqueue(event(i % 10 === 0 ? "block_completed" : "active", i));
      await vi.advanceTimersByTimeAsync(1000);
    }
    const s = q.stats();
    expect(s.queued).toBe(10);
    expect(s.dropped).toEqual({ attention: 30, record: 0 });
  });
});

describe("a closing page", () => {
  it("sends what is waiting with keepalive, apart from a send already under way", async () => {
    const calls: { n: number[]; keepalive: boolean }[] = [];
    let release!: () => void;
    const q = createQueue({
      send: (events, { keepalive }) => {
        calls.push({ n: ids(events), keepalive });
        if (!keepalive) return new Promise((r) => { release = () => r({ kind: "ok", accepted: events.length, duplicate: 0, inactive: 0, rejected: {} }); });
        return Promise.resolve({ kind: "ok", accepted: events.length, duplicate: 0, inactive: 0, rejected: {} });
      },
    });
    q.enqueue(event("viewed", 1));
    const first = q.flush();
    q.enqueue(event("left", 2));
    const last = q.flush({ keepalive: true });
    expect(calls).toEqual([{ n: [1], keepalive: false }, { n: [2], keepalive: true }]); // started at once, no waiting
    release();
    await Promise.all([first, last]);
    expect(q.stats()).toMatchObject({ queued: 0, sent: 2 });
  });

  it("stop() ends the timer", async () => {
    const { send, calls } = fakeSend();
    const q = createQueue({ send });
    q.enqueue(event("viewed", 1));
    q.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toHaveLength(0);
  });
});
