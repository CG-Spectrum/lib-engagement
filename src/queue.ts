// The send queue. Pure: it is handed a `send` function and a clock.
//
// - Events wait in memory and go out in batches, on a short interval and when
//   asked. Nothing is written to a cookie or to storage, so a closed tab loses
//   whatever had not been sent.
// - A batch that could not be delivered is put back and sent again later, the
//   SAME events with the SAME event_ids, so the server stores each once.
// - The buffer is bounded. When it is full the oldest attention event goes
//   first, then the oldest record event. A completion is never dropped.
import { LIMITS, VERBS, type Tier, type WireEvent } from "./contract";
import { systemClock, type Clock } from "./clock";
import { utf8Length } from "./envelope";

/** What happened to one batch. */
export type SendResult =
  /** The server took the call. Some events may still have been refused, and are counted. */
  | { kind: "ok"; accepted: number; duplicate: number; inactive: number; rejected: Record<string, number> }
  /** Not delivered, worth another try: network down, server busy. */
  | { kind: "retry"; reason: string; retryAfterMs?: number }
  /** The server said the call was too big. */
  | { kind: "too_large" }
  /** The server refused this batch and would refuse it again. */
  | { kind: "drop"; reason: string }
  /** The server will not take anything from this page: stop sending. */
  | { kind: "halt"; reason: string };

export type Send = (events: WireEvent[], options: { keepalive: boolean }) => Promise<SendResult>;

export interface QueueOptions {
  send: Send;
  clock?: Clock;
  /** Events in one call. Default and ceiling: the endpoint's cap, 100. */
  maxBatch?: number;
  /**
   * Bytes of events in one call. Default 60,000: under the endpoint's 256 kB,
   * and under the 64 KiB a browser allows a beacon or a keepalive request, so
   * the same batch can be sent while the page is closing.
   */
  maxBatchBytes?: number;
  /**
   * Events sent in any 60 seconds. Default 100, ceiling 120 (the endpoint's
   * limit for one person). When the allowance is used up, sending waits and
   * the buffer's drop order decides what is kept.
   */
  maxEventsPerMinute?: number;
  /**
   * How many answers in a row saying the app's server token was refused
   * (`upstream_unauthorised`) before sending stops for the page. Default 3.
   */
  maxUpstreamUnauthorised?: number;
  /** Events held in memory. Default 1,000. Completions may take it over. */
  maxBuffer?: number;
  /**
   * How long an event waits before a send. Default 30 seconds. A heartbeat
   * loses nothing by waiting: the server files it under the minute in its
   * `occurred_at`, not the minute it arrived.
   */
  flushMs?: number;
  /** First wait after a failed send; it doubles each time. Default 2 seconds. */
  backoffMs?: number;
  /** Longest wait between tries. Default 5 minutes. */
  maxBackoffMs?: number;
  /** 0 to 1, for jitter. Default Math.random. */
  random?: () => number;
}

export interface QueueStats {
  /** Waiting in memory now. */
  queued: number;
  /** Events the server answered for. */
  sent: number;
  accepted: number;
  /** An event_id already held, or a heartbeat for a minute already held. Expected, not an error. */
  duplicate: number;
  /** Heartbeats the active-time rule did not count. */
  inactive: number;
  /** Events the server refused, by its reason code. */
  rejected: Record<string, number>;
  /** Events dropped because the buffer was full. Completions are never among them. */
  dropped: { attention: number; record: number };
  /** Events given up on because the server refused the whole batch. */
  refused: number;
  /** Failed sends in a row. */
  failures: number;
  /** Why sending has stopped for good on this page (`session_ended` after a 401, `upstream_unauthorised` after three of those), or null. */
  halted: string | null;
}

export interface Queue {
  enqueue(event: WireEvent): void;
  /** Send what is waiting now. `keepalive` is for a page that is closing. */
  flush(options?: { keepalive?: boolean }): Promise<void>;
  stats(): QueueStats;
  /** Stop the timer. Nothing more is sent unless flush is called. */
  stop(): void;
}

const MAX_RETRY_AFTER_MS = 15 * 60_000;
const MINUTE_MS = 60_000;

const tierOf = (event: WireEvent): Tier => VERBS[event.verb].tier;

export function createQueue(options: QueueOptions): Queue {
  const clock = options.clock ?? systemClock;
  const maxBatch = Math.max(1, Math.min(options.maxBatch ?? LIMITS.maxEventsPerCall, LIMITS.maxEventsPerCall));
  const maxBatchBytes = Math.min(options.maxBatchBytes ?? 60_000, LIMITS.maxBodyBytes - 1024);
  const maxBuffer = Math.max(1, options.maxBuffer ?? 1000);
  const flushMs = options.flushMs ?? 30_000;
  const perMinute = Math.max(1, Math.min(options.maxEventsPerMinute ?? 100, LIMITS.maxEventsPerMinute));
  const maxUpstreamUnauthorised = Math.max(1, options.maxUpstreamUnauthorised ?? 3);
  const backoffMs = options.backoffMs ?? 2000;
  const maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000;
  const random = options.random ?? Math.random;

  let items: WireEvent[] = [];
  let batchCap = maxBatch;
  let timer: unknown;
  let running: Promise<void> | undefined;
  let stopped = false;
  let upstreamUnauthorised = 0; // answers in a row
  const sentLog: { at: number; n: number }[] = []; // what went out in the last minute
  let retryAfterMs = 0; // what the server asked for on the last failure
  const stats: QueueStats = {
    queued: 0, sent: 0, accepted: 0, duplicate: 0, inactive: 0, rejected: {}, dropped: { attention: 0, record: 0 },
    refused: 0, failures: 0, halted: null,
  };

  /** Make room: the oldest attention event, else the oldest record event. */
  function dropOne(): boolean {
    for (const tier of ["attention", "record"] as const) {
      const i = items.findIndex((e) => tierOf(e) === tier);
      if (i >= 0) {
        items.splice(i, 1);
        stats.dropped[tier] += 1;
        return true;
      }
    }
    return false; // only completions are left, and they stay
  }

  function trim(): void {
    while (items.length > maxBuffer && dropOne()) { /* keep going */ }
  }

  /** How many more events may go out now, inside the per-minute allowance. */
  function allowance(): number {
    const now = clock.mono();
    while (sentLog.length > 0 && now - sentLog[0]!.at >= MINUTE_MS) sentLog.shift();
    return perMinute - sentLog.reduce((sum, entry) => sum + entry.n, 0);
  }

  /** How long until some allowance comes back. 0 when there is some now. */
  function allowanceWait(): number {
    return allowance() > 0 || sentLog.length === 0 ? 0 : MINUTE_MS - (clock.mono() - sentLog[0]!.at);
  }

  function takeBatch(): WireEvent[] {
    let bytes = 0;
    let n = 0;
    const cap = Math.min(batchCap, allowance());
    while (n < items.length && n < cap) {
      bytes += utf8Length(JSON.stringify(items[n])) + 1;
      if (n > 0 && bytes > maxBatchBytes) break;
      n += 1;
    }
    if (n > 0) sentLog.push({ at: clock.mono(), n }); // counted when sent, delivered or not
    return items.splice(0, n);
  }

  function schedule(): void {
    if (timer !== undefined || stopped || stats.halted || items.length === 0) return;
    let wait = flushMs;
    if (stats.failures > 0) {
      const base = Math.min(maxBackoffMs, backoffMs * 2 ** (stats.failures - 1));
      wait = Math.max(Math.round(base * (0.75 + random() * 0.5)), retryAfterMs);
    }
    timer = clock.setTimeout(() => {
      timer = undefined;
      void flush();
    }, Math.max(wait, allowanceWait()));
  }

  async function run(keepalive: boolean): Promise<void> {
    while (items.length > 0 && !stats.halted) {
      const batch = takeBatch();
      if (batch.length === 0) return; // the minute's allowance is used up: the timer comes back for the rest
      let result: SendResult;
      try {
        result = await options.send(batch, { keepalive });
      } catch {
        result = { kind: "retry", reason: "send_threw" };
      }
      if (result.kind !== "retry" || result.reason !== "upstream_unauthorised") upstreamUnauthorised = 0;
      if (result.kind === "ok") {
        stats.failures = 0;
        stats.sent += batch.length;
        stats.accepted += result.accepted;
        stats.duplicate += result.duplicate;
        stats.inactive += result.inactive;
        for (const [reason, n] of Object.entries(result.rejected)) stats.rejected[reason] = (stats.rejected[reason] ?? 0) + n;
      } else if (result.kind === "too_large") {
        if (batch.length === 1) {
          stats.refused += 1; // one event the server will not take at any batch size
        } else {
          batchCap = Math.max(1, Math.floor(batch.length / 2));
          items.unshift(...batch);
        }
      } else if (result.kind === "drop") {
        stats.refused += batch.length;
      } else if (result.kind === "halt") {
        stats.halted = result.reason;
        items = [];
      } else if (result.reason === "upstream_unauthorised" && ++upstreamUnauthorised >= maxUpstreamUnauthorised) {
        // The app's server cannot get its token accepted. Asking again will not help this page.
        stats.halted = "upstream_unauthorised";
        items = [];
      } else {
        // Back to the front, the same objects with the same ids, for the next try.
        items.unshift(...batch);
        trim();
        stats.failures += 1;
        // The server may say how long to stay away. Honoured, up to 15 minutes.
        retryAfterMs = Math.min(Math.max(0, result.retryAfterMs ?? 0), MAX_RETRY_AFTER_MS);
        return;
      }
    }
  }

  function flush(opts: { keepalive?: boolean } = {}): Promise<void> {
    if (timer !== undefined) {
      clock.clearTimeout(timer);
      timer = undefined;
    }
    // A closing page cannot wait for a send already under way: what is still
    // waiting goes in its own call. Events in flight are not in `items`, so
    // nothing is sent twice by this.
    if (opts.keepalive) return run(true).finally(schedule);
    running ??= run(false).finally(() => {
      running = undefined;
      schedule();
    });
    return running;
  }

  return {
    enqueue(event) {
      if (stats.halted) return;
      items.push(event);
      trim();
      schedule();
    },
    flush,
    stats: () => ({ ...stats, queued: items.length, rejected: { ...stats.rejected }, dropped: { ...stats.dropped } }),
    stop() {
      stopped = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
    },
  };
}
