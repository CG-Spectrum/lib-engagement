// Blocks in a lesson. Pure.
//
// A block emits `reached` once per view, the first time it enters the
// viewport, and `block_completed` once per view by its type's own rule (the
// host app decides when a block is complete and says how).
import type { BlockCompletedHow, ObjectRef, Verb } from "./contract";

export interface BlockTrackerOptions {
  emit: (verb: Verb, payload: Record<string, unknown>, object: ObjectRef) => void;
}

export interface BlockTracker {
  reached(blockId: string, version?: string): void;
  completed(blockId: string, how: BlockCompletedHow, version?: string): void;
  /** A new view: every block may be reached and completed again. */
  reset(): void;
}

export function createBlockTracker(options: BlockTrackerOptions): BlockTracker {
  const reached = new Set<string>();
  const completed = new Set<string>();
  const block = (ref: string, version?: string): ObjectRef => ({ kind: "block", ref, ...(version ? { version } : {}) });
  return {
    reached(blockId, version) {
      if (reached.has(blockId)) return;
      reached.add(blockId);
      options.emit("reached", { block_id: blockId }, block(blockId, version));
    },
    completed(blockId, how, version) {
      if (completed.has(blockId)) return;
      completed.add(blockId);
      options.emit("block_completed", { block_id: blockId, how }, block(blockId, version));
    },
    reset() {
      reached.clear();
      completed.clear();
    },
  };
}
