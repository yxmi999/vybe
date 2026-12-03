// The editor's one in-flight background export, remembered in the browser so
// leaving the page doesn't lose it: the next visit to the editor reopens the
// project and keeps waiting for the same job.

const KEY = "vybe:pending-render";
// Server jobs are killed after 5 minutes; past this the record is useless.
const MAX_AGE_MS = 10 * 60_000;

export type PendingRender<S = unknown> = {
  v: 1;
  jobId: number;
  mode: "schedule" | "save";
  title: string;
  safeName: string;
  startedAt: number;
  session: S | null; // editor snapshot, to reopen the project on return
};

function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

export function savePendingRender<S>(rec: PendingRender<S>) {
  try { storage()?.setItem(KEY, JSON.stringify(rec)); } catch { /* quota/blocked: export still works, just not resumable */ }
}

export function loadPendingRender<S = unknown>(): PendingRender<S> | null {
  const ls = storage();
  if (!ls) return null;
  try {
    const rec = JSON.parse(ls.getItem(KEY) ?? "null") as PendingRender<S> | null;
    if (!rec || rec.v !== 1 || typeof rec.jobId !== "number") return null;
    if (Date.now() - rec.startedAt > MAX_AGE_MS) { ls.removeItem(KEY); return null; }
    return rec;
  } catch {
    return null;
  }
}

export function clearPendingRender() {
  try { storage()?.removeItem(KEY); } catch { /* ignore */ }
}
