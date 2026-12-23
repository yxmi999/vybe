// Autosaved editor projects, so a refresh, crash or closed tab never loses an
// edit. Like edit-session.ts, only small JSON is kept in the browser: the
// video, music and overlays are already in server storage. Drafts are stored
// per account, so people sharing a browser don't see each other's projects.

const ROOT = "vybe:draft:";
const TTL_MS = 7 * 86_400_000; // matches the free-tier source retention
const MAX_DRAFTS = 6;

export type EditDraft<T = unknown> = {
  v: 1;
  id: string;
  savedAt: number;
  title: string;
  thumbnailUrl: string;
  duration: number; // edited length, seconds
  data: T;
};

function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}
const prefix = (userId: number | string) => `${ROOT}${userId}:`;

/** This account's drafts, newest first. Expired and corrupt ones are removed. */
export function listDrafts<T = unknown>(userId: number | string): EditDraft<T>[] {
  const ls = storage();
  if (!ls) return [];
  const out: EditDraft<T>[] = [];
  const dead: string[] = [];
  for (let i = 0; i < ls.length; i++) {
    const key = ls.key(i);
    if (!key?.startsWith(prefix(userId))) continue;
    try {
      const d = JSON.parse(ls.getItem(key) ?? "") as EditDraft<T>;
      if (d?.v === 1 && d.data && Date.now() - d.savedAt < TTL_MS) out.push(d);
      else dead.push(key);
    } catch { dead.push(key); }
  }
  for (const k of dead) ls.removeItem(k);
  return out.sort((a, b) => b.savedAt - a.savedAt);
}

/** Save (or update) a draft. False when the browser won't store it. */
export function saveDraft<T>(userId: number | string, draft: Omit<EditDraft<T>, "v" | "savedAt">): boolean {
  const ls = storage();
  if (!ls) return false;
  const others = listDrafts(userId).filter((d) => d.id !== draft.id);
  for (const d of others.splice(MAX_DRAFTS - 1)) ls.removeItem(prefix(userId) + d.id);
  const value = JSON.stringify({ ...draft, v: 1, savedAt: Date.now() });
  // Storage full: drop the oldest other drafts until this one fits.
  for (;;) {
    try { ls.setItem(prefix(userId) + draft.id, value); return true; }
    catch {
      const oldest = others.pop();
      if (!oldest) return false;
      ls.removeItem(prefix(userId) + oldest.id);
    }
  }
}

export function deleteDraft(userId: number | string, id: string) {
  try { storage()?.removeItem(prefix(userId) + id); } catch { /* ignore */ }
}
