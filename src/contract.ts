// The wire contract, as the browser sees it: a copy of what the ingest
// endpoint accepts. The server holds the verb list and the limits as data and
// can change them without a deploy, so this copy can go stale: the server's
// answer is always the judge, and its reject counts are kept in stats().

/** The contract version every event is stamped with. */
export const CONTRACT_VERSION = "1.0";

export const LIMITS = {
  /** Events in one call. Over this the endpoint answers 413 and records nothing. */
  maxEventsPerCall: 100,
  /** Events one person may send in a minute. The emitter keeps under it (see the queue). */
  maxEventsPerMinute: 120,
  /** Bytes in one request body the endpoint will read. */
  maxBodyBytes: 256 * 1024,
  /** Bytes in one event's payload, as JSON. */
  maxPayloadBytes: 2048,
  /** Characters in one payload string. */
  maxStringChars: 300,
  /** Characters of a student's own words (search text). Only a service may send them. */
  maxDetailTextChars: 200,
} as const;

/** The surfaces a browser emitter may be. */
export const SURFACES = ["lessons", "portal", "library", "player"] as const;
export type Surface = (typeof SURFACES)[number];

/** `page` is a portal page, for example `portal/my-record`. */
export const OBJECT_KINDS = ["lesson", "block", "video", "assessment", "document", "talk", "page"] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

/**
 * What an event was done to, and the version served. `ref` is a lineage id,
 * which is a UUID, for every kind but `page`; a page is named by its path,
 * for example `portal/my-record`.
 */
export interface ObjectRef {
  kind: ObjectKind;
  ref: string;
  version?: string;
}

/**
 * How much it costs to lose an event when the buffer is full.
 * attention: dropped first (heartbeats and player button presses).
 * record: dropped only when no attention event is left.
 * completion: never dropped.
 */
export type Tier = "attention" | "record" | "completion";

interface VerbRule {
  /** The event must name an object. */
  object: boolean;
  required: readonly string[];
  allowed: readonly string[];
  tier: Tier;
}

/**
 * The verbs a browser may send, with the payload keys each takes.
 * `active` is a heartbeat: the server never stores it, it keeps one row per
 * active minute.
 */
export const VERBS = {
  viewed: { object: true, required: [], allowed: ["referrer_view_id"], tier: "record" },
  left: { object: true, required: ["seconds_visible"], allowed: [], tier: "record" },
  active: { object: false, required: ["input", "scrolled", "playing"], allowed: [], tier: "attention" },
  reached: { object: true, required: ["block_id"], allowed: [], tier: "record" },
  block_completed: { object: true, required: ["block_id", "how"], allowed: [], tier: "completion" },
  video_played: { object: true, required: ["position"], allowed: ["rate"], tier: "attention" },
  video_paused: { object: true, required: ["position"], allowed: ["rate"], tier: "attention" },
  // The video reached its end. Its own verb, so finishing a video can be told
  // from pausing it. Kept ahead of attention events when
  // the buffer is full: it is what "watched to the end" is answered from.
  video_ended: { object: true, required: ["position"], allowed: [], tier: "record" },
  video_seeked: { object: true, required: ["position"], allowed: ["from_position", "rate"], tier: "attention" },
  video_rate: { object: true, required: ["position", "rate"], allowed: [], tier: "attention" },
  video_segment: { object: true, required: ["from", "to", "rate"], allowed: [], tier: "record" },
  interacted: { object: true, required: ["block_id", "kind"], allowed: [], tier: "record" },
  opened_link: { object: false, required: ["host", "path"], allowed: [], tier: "record" },
  // `searched` is NOT here: only a service may record it (see ./server).
} as const satisfies Record<string, VerbRule>;

export type Verb = keyof typeof VERBS;

export const isVerb = (v: unknown): v is Verb => typeof v === "string" && Object.hasOwn(VERBS, v);

/** How a block came to be complete. */
export type BlockCompletedHow = "seen" | "answered" | "marked_done";

// The same shapes the store checks.
export const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const OBJECT_REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
export const OBJECT_VERSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** One event as it is sent. These nine fields are the only ones the endpoint reads. */
export interface WireEvent {
  event_id: string;
  occurred_at: string;
  verb: Verb;
  view_id: string;
  object_kind?: ObjectKind;
  object_ref?: string;
  object_version?: string;
  payload: Record<string, PayloadValue>;
  contract_version: string;
}

export type PayloadValue = string | number | boolean | null;
