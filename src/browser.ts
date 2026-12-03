// The browser bindings: the thin part that touches the page.
//
// ⛔ The input and scroll listeners take NO argument. They cannot read a key,
// a character, a pointer position, a field or its contents, because they are
// never handed the event. All they do is tell the emitter "there was input"
// or "there was scrolling". No listener is attached to a form field.
// ⛔ Nothing here writes a cookie or uses localStorage or sessionStorage.
import type { Emitter } from "./emitter";

interface Target {
  addEventListener(type: string, listener: (event: any) => void, options?: { passive?: boolean; capture?: boolean }): void;
  removeEventListener(type: string, listener: (event: any) => void, options?: { capture?: boolean }): void;
}

export interface WindowLike extends Target {}
export interface DocumentLike extends Target {
  visibilityState?: string;
}

export interface BrowserEnv {
  window?: WindowLike;
  document?: DocumentLike;
}

/** Events that mean "the person did something". Listened for on the window, never on a field. */
export const INPUT_EVENTS = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"] as const;

/**
 * Wires the page to the emitter: visibility, page hide and restore, and the
 * two activity flags. Returns a function that removes every listener.
 * Does nothing when the emitter is off.
 */
export function bindBrowser(emitter: Emitter, env: BrowserEnv = {}): () => void {
  const win = env.window ?? (globalThis as { window?: WindowLike }).window;
  const doc = env.document ?? (globalThis as { document?: DocumentLike }).document;
  if (!emitter.enabled || !win || !doc) return () => {};

  const undo: (() => void)[] = [];
  const listen = (target: Target, type: string, listener: (event: any) => void): void => {
    target.addEventListener(type, listener, { passive: true, capture: true });
    undo.push(() => target.removeEventListener(type, listener, { capture: true }));
  };

  const onInput = (): void => emitter.noteInput();
  const onScroll = (): void => emitter.noteScroll();
  for (const type of INPUT_EVENTS) listen(win, type, onInput);
  listen(doc, "scroll", onScroll); // capture, so scrolling inside a panel counts too

  // A hidden tab: segments close and the queue is sent by beacon.
  // `visibilitychange` is the last event a phone reliably gives a page.
  listen(doc, "visibilitychange", () => emitter.setVisible(doc.visibilityState !== "hidden"));
  // The page is going away, or into the back-forward cache: the view ends.
  listen(win, "pagehide", () => emitter.pageHide());
  // Restored from the back-forward cache: the same page, a new view.
  listen(win, "pageshow", (event: { persisted?: boolean } | undefined) => {
    if (event?.persisted) emitter.resumeView();
  });

  emitter.setVisible(doc.visibilityState !== "hidden");
  return () => {
    for (const fn of undo.splice(0)) fn();
  };
}

/** The attribute that marks a block, holding its lineage id. */
export const BLOCK_ATTR = "data-cgsi-block";
/** The attribute holding the block's content version. */
export const BLOCK_VERSION_ATTR = "data-cgsi-block-version";

interface ElementLike {
  getAttribute(name: string): string | null;
}

interface ObserverLike {
  observe(element: any): void;
  unobserve(element: any): void;
  disconnect(): void;
}

export interface ObserveBlocksOptions {
  /** Defaults to the global IntersectionObserver. */
  IntersectionObserver?: new (callback: (entries: { isIntersecting: boolean; target: any }[]) => void, init?: { threshold?: number }) => ObserverLike;
}

export interface BlockObserver {
  /** Look again for marked blocks (after the page added some). */
  rescan(): void;
  disconnect(): void;
}

/**
 * Watches every element under `root` marked `data-cgsi-block="<lineage id>"`
 * (and `data-cgsi-block-version="<version>"`) and emits `reached` the first
 * time each enters the viewport. Call it again for each new view.
 */
export function observeBlocks(
  emitter: Emitter,
  root: { querySelectorAll(selector: string): ArrayLike<ElementLike> },
  options: ObserveBlocksOptions = {},
): BlockObserver {
  const Observer = options.IntersectionObserver
    ?? (globalThis as { IntersectionObserver?: ObserveBlocksOptions["IntersectionObserver"] }).IntersectionObserver;
  if (!emitter.enabled || !Observer) return { rescan() {}, disconnect() {} };

  const watched = new Set<ElementLike>();
  const observer = new Observer((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const element = entry.target as ElementLike;
      const id = element.getAttribute(BLOCK_ATTR);
      if (id) emitter.reached(id, element.getAttribute(BLOCK_VERSION_ATTR) ?? undefined);
      observer.unobserve(element);
    }
  }, { threshold: 0 });

  function rescan(): void {
    for (const element of Array.from(root.querySelectorAll(`[${BLOCK_ATTR}]`))) {
      if (watched.has(element)) continue;
      watched.add(element);
      observer.observe(element);
    }
  }
  rescan();
  return { rescan, disconnect: () => observer.disconnect() };
}
