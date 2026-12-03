// Builds one event for the wire. Pure: no DOM, no network.
//
// ⛔ The event is built field by field from a fixed list. Nothing the caller
// passes is copied across whole, so a person, organisation, region, surface or
// source can never reach the wire, in the envelope or in the payload. The
// server takes the person from the token.
import {
  CONTRACT_VERSION, LIMITS, OBJECT_KINDS, OBJECT_REF, OBJECT_VERSION, UUID, VERBS, isVerb,
  type ObjectRef, type PayloadValue, type Verb, type WireEvent,
} from "./contract";

export interface EventInput {
  verb: Verb;
  viewId: string;
  object?: ObjectRef;
  payload?: Record<string, unknown>;
  /** When it happened, in milliseconds since the epoch. */
  occurredAt: number;
}

/** Why an event was not built. The names match the server's reject reasons. */
export type InvalidReason = "unknown_verb" | "bad_view_id" | "bad_object" | "bad_payload" | "payload_too_large";

export type BuildResult = { ok: true; event: WireEvent } | { ok: false; reason: InvalidReason };

/** A random version 4 UUID. Throws where the browser has no secure random source. */
export function randomUuid(source: Pick<Crypto, "getRandomValues"> & { randomUUID?: () => string } = globalThis.crypto): string {
  if (typeof source.randomUUID === "function") return source.randomUUID();
  const b = source.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Bytes a string takes as UTF-8. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; } // a surrogate pair
    else bytes += 3;
  }
  return bytes;
}

/** Payload keys that hold an id: each must be a UUID or the event is not sent. */
const ID_KEYS = new Set(["block_id", "referrer_view_id"]);

const isValue = (v: unknown): v is PayloadValue =>
  v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))
  || (typeof v === "string" && v.length <= LIMITS.maxStringChars);

export function buildEvent(input: EventInput, uuid: () => string = randomUuid): BuildResult {
  if (!isVerb(input.verb)) return { ok: false, reason: "unknown_verb" };
  const rule = VERBS[input.verb];
  if (typeof input.viewId !== "string" || !UUID.test(input.viewId)) return { ok: false, reason: "bad_view_id" };

  const object = input.object;
  if (object) {
    // A lineage id is a UUID. Only a page is named by a path.
    if (!(OBJECT_KINDS as readonly string[]).includes(object.kind) || typeof object.ref !== "string"
      || !(object.kind === "page" ? OBJECT_REF : UUID).test(object.ref)
      || (object.version != null && (typeof object.version !== "string" || !OBJECT_VERSION.test(object.version)))) {
      return { ok: false, reason: "bad_object" };
    }
  } else if (rule.object) {
    return { ok: false, reason: "bad_object" };
  }

  // Only the keys this verb takes. Anything else the caller passed is left behind.
  const payload: Record<string, PayloadValue> = {};
  const given = input.payload ?? {};
  for (const key of [...rule.required, ...rule.allowed]) {
    if (!Object.hasOwn(given, key) || given[key] === undefined) continue;
    const value = given[key];
    if (!isValue(value)) return { ok: false, reason: "bad_payload" };
    if (ID_KEYS.has(key) && (typeof value !== "string" || !UUID.test(value))) return { ok: false, reason: "bad_payload" };
    payload[key] = value;
  }
  if (rule.required.some((key) => !Object.hasOwn(payload, key))) return { ok: false, reason: "bad_payload" };
  if (utf8Length(JSON.stringify(payload)) > LIMITS.maxPayloadBytes) return { ok: false, reason: "payload_too_large" };

  const event: WireEvent = {
    event_id: uuid(),
    occurred_at: new Date(input.occurredAt).toISOString(), // always UTC, with its Z
    verb: input.verb,
    view_id: input.viewId,
    payload,
    contract_version: CONTRACT_VERSION,
  };
  if (object) {
    event.object_kind = object.kind;
    event.object_ref = object.ref;
    if (object.version != null) event.object_version = object.version;
  }
  return { ok: true, event };
}
