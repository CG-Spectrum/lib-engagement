import { describe, expect, it } from "vitest";
import { CONTRACT_VERSION, UUID } from "./contract";
import { buildEvent, randomUuid, utf8Length } from "./envelope";
import { VIEW } from "./testing";

const lesson = { kind: "lesson", ref: "10000000-0000-4000-8000-0000000000aa", version: "v3" } as const;
const at = Date.UTC(2026, 11, 2, 1, 2, 3, 4);

describe("buildEvent", () => {
  it("builds the nine fields the endpoint reads and nothing else", () => {
    const r = buildEvent({ verb: "left", viewId: VIEW, object: lesson, payload: { seconds_visible: 12 }, occurredAt: at });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.event).sort()).toEqual(["contract_version", "event_id", "object_kind", "object_ref", "object_version",
      "occurred_at", "payload", "verb", "view_id"]);
    expect(r.event.event_id).toMatch(UUID);
    expect(r.event.occurred_at).toBe("2026-12-02T01:02:03.004Z");
    expect(r.event.occurred_at).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$/);
    expect(r.event.contract_version).toBe(CONTRACT_VERSION);
    expect(r.event.payload).toEqual({ seconds_visible: 12 });
  });

  it("never carries a person, whatever the caller passes", () => {
    const input = {
      verb: "viewed", viewId: VIEW, object: { ...lesson, person_id: "p1" }, occurredAt: at,
      payload: { person_id: "p1", email: "a@b.c", user: "x", referrer_view_id: VIEW },
      person: "p1", person_id: "p1", subject: "s", email: "a@b.c", organisation: "o", region: "au", surface: "portal", source: "sage_server",
    };
    const r = buildEvent(input as never);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const wire = JSON.stringify(r.event);
    for (const word of ["person", "email", "subject", "user", "organisation", "region", "surface", "source", "p1", "a@b.c"]) {
      expect(wire).not.toContain(word);
    }
    expect(r.event.payload).toEqual({ referrer_view_id: VIEW });
  });

  it("refuses what the server would refuse", () => {
    const base = { viewId: VIEW, occurredAt: at };
    expect(buildEvent({ ...base, verb: "signed_in" as never })).toEqual({ ok: false, reason: "unknown_verb" });
    expect(buildEvent({ ...base, verb: "viewed", viewId: "nope", object: lesson })).toEqual({ ok: false, reason: "bad_view_id" });
    expect(buildEvent({ ...base, verb: "viewed" })).toEqual({ ok: false, reason: "bad_object" });
    expect(buildEvent({ ...base, verb: "viewed", object: { kind: "lesson", ref: "has space" } })).toEqual({ ok: false, reason: "bad_object" });
    expect(buildEvent({ ...base, verb: "viewed", object: { kind: "person" as never, ref: "x" } })).toEqual({ ok: false, reason: "bad_object" });
    expect(buildEvent({ ...base, verb: "left", object: lesson })).toEqual({ ok: false, reason: "bad_payload" });
    expect(buildEvent({ ...base, verb: "left", object: lesson, payload: { seconds_visible: { n: 1 } } })).toEqual({ ok: false, reason: "bad_payload" });
    expect(buildEvent({ ...base, verb: "opened_link", payload: { host: "a", path: "x".repeat(301) } })).toEqual({ ok: false, reason: "bad_payload" });
  });

  it("takes only a UUID for a lineage id, and a path only for a page", () => {
    const base = { viewId: VIEW, occurredAt: at };
    const id = "20000000-0000-4000-8000-000000000001";
    for (const kind of ["lesson", "block", "video", "assessment", "document", "talk"] as const) {
      expect(buildEvent({ ...base, verb: "viewed", object: { kind, ref: "les_1" } })).toEqual({ ok: false, reason: "bad_object" });
      expect(buildEvent({ ...base, verb: "viewed", object: { kind, ref: "portal/my-record" } })).toEqual({ ok: false, reason: "bad_object" });
      expect(buildEvent({ ...base, verb: "viewed", object: { kind, ref: id } }).ok).toBe(true);
    }
    expect(buildEvent({ ...base, verb: "viewed", object: { kind: "page", ref: "portal/my-record" } }).ok).toBe(true);
    const block = { kind: "block", ref: id } as const;
    expect(buildEvent({ ...base, verb: "reached", object: block, payload: { block_id: "blk_1" } })).toEqual({ ok: false, reason: "bad_payload" });
    expect(buildEvent({ ...base, verb: "interacted", object: block, payload: { block_id: 7, kind: "tab" } })).toEqual({ ok: false, reason: "bad_payload" });
    expect(buildEvent({ ...base, verb: "reached", object: block, payload: { block_id: id } }).ok).toBe(true);
    expect(buildEvent({ ...base, verb: "viewed", object: block, payload: { referrer_view_id: "previous" } })).toEqual({ ok: false, reason: "bad_payload" });
  });

  it("lets a verb that needs no object go without one", () => {
    const r = buildEvent({ verb: "active", viewId: VIEW, occurredAt: at, payload: { input: true, scrolled: false, playing: false } });
    expect(r.ok && !("object_kind" in r.event)).toBe(true);
  });
});

describe("randomUuid", () => {
  it("makes a version 4 UUID with or without randomUUID", () => {
    expect(randomUuid()).toMatch(UUID);
    const made = randomUuid({ getRandomValues: ((a: Uint8Array) => globalThis.crypto.getRandomValues(a)) as never });
    expect(made).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("utf8Length", () => {
  it("counts bytes, not characters", () => {
    for (const s of ["abc", "é", "日本", "😀x"]) expect(utf8Length(s)).toBe(new TextEncoder().encode(s).length);
  });
});
