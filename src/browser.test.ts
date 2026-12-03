import { describe, expect, it, vi } from "vitest";
import { BLOCK_ATTR, BLOCK_VERSION_ATTR, INPUT_EVENTS, bindBrowser, observeBlocks } from "./browser";
import type { Emitter } from "./emitter";

function fakeTarget() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  return {
    listeners,
    addEventListener: (type: string, fn: (event: any) => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn),
    removeEventListener: (type: string, fn: (event: any) => void) => void listeners.get(type)?.delete(fn),
    fire(type: string, event?: unknown) {
      listeners.get(type)?.forEach((fn) => fn(event));
    },
    count: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

function fakeEmitter(enabled = true) {
  return {
    enabled, setVisible: vi.fn(), noteInput: vi.fn(), noteScroll: vi.fn(), pageHide: vi.fn(), resumeView: vi.fn(), reached: vi.fn(),
  } as unknown as Emitter & Record<"setVisible" | "noteInput" | "noteScroll" | "pageHide" | "resumeView" | "reached", ReturnType<typeof vi.fn>>;
}

/** An event that throws if anything on it is read. */
const untouchable = new Proxy({}, {
  get(_t, key) { throw new Error(`the listener read event.${String(key)}`); },
  has() { throw new Error("the listener looked inside the event"); },
  ownKeys() { throw new Error("the listener listed the event"); },
});

describe("bindBrowser", () => {
  it("turns input and scrolling into two flags without reading the event", () => {
    const window = fakeTarget();
    const document = Object.assign(fakeTarget(), { visibilityState: "visible" });
    const emitter = fakeEmitter();
    bindBrowser(emitter, { window, document });
    for (const type of INPUT_EVENTS) window.fire(type, untouchable);
    document.fire("scroll", untouchable);
    expect(emitter.noteInput).toHaveBeenCalledTimes(INPUT_EVENTS.length);
    expect(emitter.noteScroll).toHaveBeenCalledTimes(1);
    for (const call of [...emitter.noteInput.mock.calls, ...emitter.noteScroll.mock.calls]) expect(call).toEqual([]);
  });

  it("listens for nothing that carries text", () => {
    const window = fakeTarget();
    const document = Object.assign(fakeTarget(), { visibilityState: "visible" });
    bindBrowser(fakeEmitter(), { window, document });
    const types = [...window.listeners.keys(), ...document.listeners.keys()];
    for (const banned of ["input", "change", "keypress", "keyup", "beforeinput", "paste", "copy", "cut", "compositionend", "submit", "focusin"]) {
      expect(types).not.toContain(banned);
    }
  });

  it("follows visibility, page hide and a restore from the back-forward cache", () => {
    const window = fakeTarget();
    const document = Object.assign(fakeTarget(), { visibilityState: "hidden" });
    const emitter = fakeEmitter();
    bindBrowser(emitter, { window, document });
    expect(emitter.setVisible).toHaveBeenLastCalledWith(false); // read once at the start
    document.visibilityState = "visible";
    document.fire("visibilitychange");
    expect(emitter.setVisible).toHaveBeenLastCalledWith(true);
    document.visibilityState = "hidden";
    document.fire("visibilitychange");
    expect(emitter.setVisible).toHaveBeenLastCalledWith(false);
    window.fire("pagehide", {});
    expect(emitter.pageHide).toHaveBeenCalledTimes(1);
    window.fire("pageshow", { persisted: false });
    expect(emitter.resumeView).not.toHaveBeenCalled();
    window.fire("pageshow", { persisted: true });
    expect(emitter.resumeView).toHaveBeenCalledTimes(1);
  });

  it("removes every listener, and attaches none when the emitter is off", () => {
    const window = fakeTarget();
    const document = Object.assign(fakeTarget(), { visibilityState: "visible" });
    const unbind = bindBrowser(fakeEmitter(), { window, document });
    expect(window.count() + document.count()).toBeGreaterThan(0);
    unbind();
    expect(window.count() + document.count()).toBe(0);

    const off = fakeEmitter(false);
    bindBrowser(off, { window, document });
    expect(window.count() + document.count()).toBe(0);
    expect(off.setVisible).not.toHaveBeenCalled();
  });
});

describe("observeBlocks", () => {
  function setup(enabled = true) {
    const element = (id: string | null, version: string | null) => ({
      getAttribute: (name: string) => (name === BLOCK_ATTR ? id : name === BLOCK_VERSION_ATTR ? version : null),
    });
    const elements = [element("20000000-0000-4000-8000-000000000001", "v2"), element("20000000-0000-4000-8000-000000000002", null)];
    const observed = new Set<unknown>();
    let callback!: (entries: { isIntersecting: boolean; target: unknown }[]) => void;
    let made = 0;
    class FakeObserver {
      constructor(cb: typeof callback) { callback = cb; made += 1; }
      observe(el: unknown) { observed.add(el); }
      unobserve(el: unknown) { observed.delete(el); }
      disconnect() { observed.clear(); }
    }
    const emitter = fakeEmitter(enabled);
    const root = { querySelectorAll: vi.fn((_selector: string) => elements) };
    const handle = observeBlocks(emitter, root, { IntersectionObserver: FakeObserver });
    return { elements, observed, emitter, root, handle, enter: (el: unknown, isIntersecting = true) => callback([{ isIntersecting, target: el }]), made: () => made, element };
  }

  it("emits reached with the lineage id and version when a marked block enters the viewport", () => {
    const { elements, observed, emitter, root, enter } = setup();
    expect(root.querySelectorAll).toHaveBeenCalledWith("[data-cgsi-block]");
    expect(observed.size).toBe(2);
    enter(elements[0], false); // not in view yet
    expect(emitter.reached).not.toHaveBeenCalled();
    enter(elements[0]);
    enter(elements[1]);
    expect(emitter.reached.mock.calls).toEqual([["20000000-0000-4000-8000-000000000001", "v2"], ["20000000-0000-4000-8000-000000000002", undefined]]);
    expect(observed.size).toBe(0); // each is watched until first seen, then let go
  });

  it("picks up blocks added later on rescan, without watching one twice", () => {
    const { elements, observed, handle, element, enter } = setup();
    enter(elements[0]);
    elements.push(element("20000000-0000-4000-8000-000000000003", "v1"));
    handle.rescan();
    expect(observed.size).toBe(2); // 20000000-0000-4000-8000-000000000002 and 20000000-0000-4000-8000-000000000003; 20000000-0000-4000-8000-000000000001 is not watched again
    handle.disconnect();
    expect(observed.size).toBe(0);
  });

  it("does nothing when the emitter is off", () => {
    const { made, root } = setup(false);
    expect(made()).toBe(0);
    expect(root.querySelectorAll).not.toHaveBeenCalled();
  });
});
