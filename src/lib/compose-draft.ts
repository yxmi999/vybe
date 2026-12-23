// The post being written in Compose, kept in the browser so a refresh, a
// closed tab or a trip to the Accounts page doesn't lose it. One per account.

const ROOT = "vybe:compose:";
const TTL_MS = 7 * 86_400_000;

function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

export function loadComposeDraft<T>(userId: number): T | null {
  try {
    const d = JSON.parse(storage()?.getItem(ROOT + userId) ?? "null") as { v: 1; savedAt: number; data: T } | null;
    return d?.v === 1 && Date.now() - d.savedAt < TTL_MS ? d.data : null;
  } catch { return null; }
}

/** Save the draft; null removes it. */
export function saveComposeDraft<T>(userId: number, data: T | null) {
  try {
    if (data === null) storage()?.removeItem(ROOT + userId);
    else storage()?.setItem(ROOT + userId, JSON.stringify({ v: 1, savedAt: Date.now(), data }));
  } catch { /* storage full or blocked */ }
}
