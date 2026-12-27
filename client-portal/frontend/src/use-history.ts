import { useCallback, useEffect, useRef, useState } from 'react';

const MAX_DEPTH = 50;
const DEBOUNCE_MS = 500;

interface HistoryState {
  stack: unknown[];
  index: number;
}

export interface History {
  push(v: unknown): void;
  undo(): void;
  redo(): void;
  canUndo: boolean;
  canRedo: boolean;
  reset(v: unknown): void;
}

/**
 * Per-collection undo/redo stack for the CMS editor. `current` is the value
 * being tracked (typically `values[selectedCollection]`); `apply` is called
 * with a past/future snapshot when the client undoes/redoes.
 *
 * Pushing is automatic and debounced: 500ms after `current` last changed, the
 * new value is pushed as a checkpoint — unless it's identical (by
 * `JSON.stringify`) to whatever is already on top, which keeps a burst of
 * keystrokes (each committed via `setValues` on every input event) from
 * producing one history entry per keystroke. `push` is also exposed directly
 * for callers that want an immediate, non-debounced checkpoint.
 *
 * `reset` replaces the whole stack with a single entry (the new baseline) —
 * the caller is responsible for invoking it when the tracked collection
 * changes identity (switching `selectedCollection`) or after a publish, since
 * this hook has no way to know either happened on its own (both can leave
 * `current` unchanged, e.g. re-selecting the same collection, or can change
 * it, e.g. a publish that also mutates shared state) — see Editor.tsx.
 *
 * Depth is capped at 50 entries; the oldest are dropped first.
 */
export function useHistory(current: unknown, apply: (v: unknown) => void): History {
  const [state, setState] = useState<HistoryState>(() => ({ stack: [current], index: 0 }));
  const stateRef = useRef(state);
  stateRef.current = state;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // undo()/redo() call `apply`, which (via the caller's setter) changes
  // `current` on the next render. That change is already reflected in the
  // stack — it must NOT also get scheduled as a new debounced push. This
  // flag suppresses exactly the one debounce effect run that follows.
  const suppressNextRef = useRef(false);

  const push = useCallback((v: unknown) => {
    setState((s) => {
      const top = s.stack[s.index];
      if (JSON.stringify(top) === JSON.stringify(v)) return s;
      // Pushing while the pointer isn't at the tip (client undid, then made
      // a fresh edit) discards the redo branch — standard editor semantics.
      const truncated = s.stack.slice(0, s.index + 1);
      let stack = [...truncated, v];
      let index = stack.length - 1;
      if (stack.length > MAX_DEPTH) {
        const overflow = stack.length - MAX_DEPTH;
        stack = stack.slice(overflow);
        index -= overflow;
      }
      return { stack, index };
    });
  }, []);

  useEffect(() => {
    if (suppressNextRef.current) {
      suppressNextRef.current = false;
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      push(current);
    }, DEBOUNCE_MS);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [current, push]);

  const undo = useCallback(() => {
    const s = stateRef.current;
    if (s.index <= 0) return;
    const newIndex = s.index - 1;
    suppressNextRef.current = true;
    apply(s.stack[newIndex]);
    setState((prev) => ({ ...prev, index: newIndex }));
  }, [apply]);

  const redo = useCallback(() => {
    const s = stateRef.current;
    if (s.index >= s.stack.length - 1) return;
    const newIndex = s.index + 1;
    suppressNextRef.current = true;
    apply(s.stack[newIndex]);
    setState((prev) => ({ ...prev, index: newIndex }));
  }, [apply]);

  const reset = useCallback((v: unknown) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    // Deliberately NOT setting suppressNextRef here (resist the urge to add
    // it back "for symmetry" with undo/redo below). The flag is only safe to
    // set where the very next debounce-effect run is guaranteed to be the one
    // that would otherwise double-push — i.e. where the same synchronous call
    // that sets the flag is also what changes `current` (undo/redo: apply()
    // changes `current` in the same tick, so the effect reruns on the next
    // render and consumes the flag deterministically). `reset` has no such
    // guarantee: the caller may pass a `v` equal to the CURRENT `current`
    // (e.g. after a publish that doesn't change content), in which case
    // `current` never changes again until the client's next real edit — the
    // flag would then sit here unconsumed and silently swallow that edit's
    // debounced push, dropping it from the undo stack (the bug this comment
    // replaces). `clearTimeout` above already cancels whatever stale timer
    // was pending from before the reset; that's sufficient on its own.
    setState({ stack: [v], index: 0 });
  }, []);

  return {
    push,
    undo,
    redo,
    canUndo: state.index > 0,
    canRedo: state.index < state.stack.length - 1,
    reset,
  };
}
