"use client";
// Automatic undo/redo for the editor. Instead of every control remembering to
// record itself, the hook watches the whole edit state and records one step
// each time it settles — so sliders, colours, text, framing, music and
// overlays are all undoable, and a drag or a burst of typing is ONE step.
//
// Snapshots are flat full-state objects; unchanged fields are shared by
// reference, so a step costs little.
import { useCallback, useEffect, useRef, useState } from "react";

const SETTLE_MS = 450;
const MAX_STEPS = 150;

export type HistoryOptions<T> = {
  /** False while no project is open. Call reset() when opening another one. */
  ready: boolean;
  /** True while an AI edit is applying: everything it does becomes one step. */
  busy: boolean;
  /** Are two snapshots the same edit? */
  same: (a: T, b: T) => boolean;
};

export function useAutoHistory<T>(current: T, { ready, busy, same }: HistoryOptions<T>) {
  const undoStack = useRef<T[]>([]);
  const redoStack = useRef<T[]>([]);
  const baseline = useRef<T | null>(null); // last recorded state
  const seen = useRef<T | null>(null);     // last observed state (settle detection)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointerDown = useRef(false);
  const live = useRef({ current, ready, busy, same });
  // Stack sizes for the buttons; `version` changes with every recorded step.
  const [info, setInfo] = useState({ undo: 0, redo: 0, version: 0 });

  const sync = useCallback(() => {
    setInfo((p) => ({ undo: undoStack.current.length, redo: redoStack.current.length, version: p.version + 1 }));
  }, []);

  /** Record anything not yet recorded as its own step, right now. */
  const commit = useCallback(() => {
    const l = live.current;
    if (!l.ready || l.busy || baseline.current === null || l.same(baseline.current, l.current)) return;
    clearTimeout(timer.current);
    undoStack.current.push(baseline.current);
    if (undoStack.current.length > MAX_STEPS) undoStack.current.shift();
    redoStack.current = [];
    baseline.current = l.current;
    seen.current = l.current;
    sync();
  }, [sync]);

  const reset = useCallback(() => {
    clearTimeout(timer.current);
    baseline.current = null; seen.current = null;
    if (undoStack.current.length || redoStack.current.length) {
      undoStack.current = []; redoStack.current = [];
    }
    // Version 0 = "nothing edited yet" for whatever opens next.
    setInfo((p) => (p.version === 0 ? p : { undo: 0, redo: 0, version: 0 }));
  }, []);

  // Runs after every render: cheap when nothing changed (field-by-field ===).
  useEffect(() => {
    live.current = { current, ready, busy, same };
    // No project open: forget the baseline. The next one starts fresh once the
    // editor has called reset(), which every way of opening a video does.
    if (!ready) { clearTimeout(timer.current); baseline.current = null; seen.current = null; return; }
    if (baseline.current === null) { baseline.current = current; seen.current = current; return; }
    if (seen.current !== null && same(seen.current, current)) return;
    seen.current = current;
    clearTimeout(timer.current);
    const settle = () => {
      // Mid-drag or mid-AI-edit: keep waiting so it stays one step.
      if (pointerDown.current || live.current.busy) { timer.current = setTimeout(settle, 150); return; }
      commit();
    };
    timer.current = setTimeout(settle, SETTLE_MS);
  });

  useEffect(() => {
    const down = () => { pointerDown.current = true; };
    const up = () => { pointerDown.current = false; };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
    };
  }, []);

  // Moves between the stacks. Returns the state to restore; the restored state
  // becomes the baseline so restoring it isn't recorded as a new edit.
  const move = useCallback((from: T[], to: T[]): T | null => {
    const next = from.pop();
    if (next === undefined || baseline.current === null) return null;
    to.push(baseline.current);
    baseline.current = next; seen.current = next;
    clearTimeout(timer.current);
    sync();
    return next;
  }, [sync]);

  const undo = useCallback((): T | null => {
    if (live.current.busy) return null;
    commit();
    return move(undoStack.current, redoStack.current);
  }, [commit, move]);

  const redo = useCallback((): T | null => {
    if (live.current.busy) return null;
    commit(); // a fresh edit clears redo, as everywhere else
    return move(redoStack.current, undoStack.current);
  }, [commit, move]);

  /** How many steps deep we are — pair with undoTo() to revert a whole AI edit. */
  const depth = useCallback(() => undoStack.current.length, []);
  const undoTo = useCallback((target: number): T | null => {
    let out = undo();
    while (out && undoStack.current.length > target) out = undo() ?? out;
    return out;
  }, [undo]);

  return {
    commit, undo, redo, undoTo, depth, reset,
    version: info.version,
    canUndo: info.undo > 0 && !busy,
    canRedo: info.redo > 0 && !busy,
  };
}
