// One view of one page or lesson. Pure.
//
// A view gets a `view_id` when it starts and emits `viewed`. Every event sent
// while it is open carries that id. When it ends it emits `left` with the
// seconds the tab was visible.
import type { Clock } from "./clock";
import type { ObjectRef, Verb } from "./contract";

export interface View {
  id: string;
  object: ObjectRef;
}

export interface ViewTrackerOptions {
  /** Sends an event for the given view. */
  emit: (view: View, verb: Verb, payload: Record<string, unknown>) => void;
  clock: Clock;
  uuid: () => string;
}

export interface ViewTracker {
  /** Starts a view, ending any view still open. Returns its id. */
  start(object: ObjectRef, options?: { referrerViewId?: string }): string;
  end(): void;
  setVisible(visible: boolean): void;
  current(): View | null;
  /** The view before this one, open or ended: the next view's referrer. */
  last(): View | null;
}

export function createViewTracker(options: ViewTrackerOptions): ViewTracker {
  const { emit, clock, uuid } = options;
  let view: View | null = null;
  let previous: View | null = null;
  let visible = true;
  let visibleMs = 0;
  let visibleSince = 0;

  function end(): void {
    if (!view) return;
    if (visible) visibleMs += clock.mono() - visibleSince;
    emit(view, "left", { seconds_visible: Math.round(visibleMs / 1000) });
    view = null;
  }

  return {
    start(object, opts = {}) {
      end();
      const referrer = opts.referrerViewId ?? previous?.id;
      view = { id: uuid(), object: { ...object } };
      previous = view;
      visibleMs = 0;
      visibleSince = clock.mono();
      emit(view, "viewed", referrer ? { referrer_view_id: referrer } : {});
      return view.id;
    },
    end,
    setVisible(next) {
      if (next === visible) return;
      visible = next;
      if (!view) return;
      if (next) visibleSince = clock.mono();
      else visibleMs += clock.mono() - visibleSince;
    },
    current: () => view,
    last: () => previous,
  };
}
