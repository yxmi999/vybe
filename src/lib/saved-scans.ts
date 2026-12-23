// Finished Auto-Clipper scans, kept in the browser so a refresh or closed tab
// doesn't throw away a scan that took minutes, or preview cuts that each used
// one of the month's clips. Stored per account, like edit-drafts.ts.

const ROOT = "vybe:scans:";
const TTL_MS = 7 * 86_400_000; // matches the free-tier retention of the cuts themselves
const MAX_SCANS = 8;

export type SavedScan<T = unknown> = { v: 1; id: string; savedAt: number; data: T };

function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

/** This account's scans, newest first, without expired ones. */
export function listScans<T = unknown>(userId: number): SavedScan<T>[] {
  try {
    const all = JSON.parse(storage()?.getItem(ROOT + userId) ?? "[]") as SavedScan<T>[];
    if (!Array.isArray(all)) return [];
    return all.filter((s) => s?.v === 1 && s.data && Date.now() - s.savedAt < TTL_MS);
  } catch { return []; }
}

function write(userId: number, scans: SavedScan[]) {
  const ls = storage();
  // Storage full: drop the oldest until the rest fits.
  for (let keep = scans.slice(0, MAX_SCANS); ls; keep = keep.slice(0, -1)) {
    try { ls.setItem(ROOT + userId, JSON.stringify(keep)); return; }
    catch { if (!keep.length) return; }
  }
}

/** Add a finished scan, replacing an earlier one of the same video. */
export function saveScan<T>(userId: number, id: string, data: T): SavedScan<T>[] {
  write(userId, [{ v: 1, id, savedAt: Date.now(), data }, ...listScans(userId).filter((s) => s.id !== id)]);
  return listScans<T>(userId);
}

/** Change a saved scan in place. Its age and position stay the same. */
export function updateScan<T>(userId: number, id: string, change: (data: T) => T): SavedScan<T>[] {
  write(userId, listScans<T>(userId).map((s) => (s.id === id ? { ...s, data: change(s.data) } : s)));
  return listScans<T>(userId);
}

export function deleteScan<T = unknown>(userId: number, id: string): SavedScan<T>[] {
  write(userId, listScans(userId).filter((s) => s.id !== id));
  return listScans<T>(userId);
}
