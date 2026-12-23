// To-do lines: what a typed or pasted line means, and where its link can go.
// Pure and client-safe; the API uses the same rules.

export const MAX_TODOS = 500;
export const MAX_BATCH = 200;
export const LIMITS = { title: 300, url: 2000, note: 1000 };

export type TodoInput = { title: string | null; url: string | null; note: string | null };

/** A safe absolute http(s) link, or null. "www.x.com" and "twitch.tv/…" get https. */
export function cleanUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s || /\s/.test(s) || s.length > LIMITS.url) return null;
  const known = /^(www\.|([a-z]+\.)?(twitch\.tv|kick\.com|youtube\.com|youtu\.be|tiktok\.com|instagram\.com|rumble\.com)\/)/i;
  const full = /^https?:\/\//i.test(s) ? s : known.test(s) ? `https://${s}` : null;
  if (!full) return null;
  try {
    const u = new URL(full);
    return u.hostname.includes(".") ? u.href : null;
  } catch {
    return null;
  }
}

/** One line: "https://… trim to 30s" becomes a link with the rest as its note. */
export function parseLine(line: string): TodoInput | null {
  const s = line.trim().replace(/^([-*•]|\d+[.)])\s+/, "");
  if (!s) return null;
  const words = s.split(/\s+/);
  const at = words.findIndex((w) => cleanUrl(w));
  if (at < 0) return { title: s.slice(0, LIMITS.title), url: null, note: null };
  const rest = [...words.slice(0, at), ...words.slice(at + 1)].join(" ").replace(/^[-–—:]\s*|\s*[-–—:]$/g, "");
  return { title: null, url: cleanUrl(words[at]), note: rest.slice(0, LIMITS.note) || null };
}

export function parseLines(text: string): TodoInput[] {
  return text.split(/\r?\n/).map(parseLine).filter((x): x is TodoInput => !!x);
}

const SITES: [RegExp, string][] = [
  [/(^|\.)twitch\.tv$/, "Twitch"], [/(^|\.)kick\.com$/, "Kick"], [/(^|\.)(youtube\.com|youtu\.be)$/, "YouTube"],
  [/(^|\.)tiktok\.com$/, "TikTok"], [/(^|\.)instagram\.com$/, "Instagram"], [/(^|\.)rumble\.com$/, "Rumble"],
];

/**
 * What a link is. "clip" opens in the editor; "stream" is a full broadcast,
 * which the editor refuses (or would download whole), so it goes to the
 * Auto-Clipper instead; "other" just opens.
 */
export function describeLink(url: string): { site: string; kind: "clip" | "stream" | "other"; label: string } {
  let u: URL;
  try { u = new URL(url); } catch { return { site: "Link", kind: "other", label: url }; }
  const host = u.hostname.replace(/^www\./, "");
  const site = SITES.find(([re]) => re.test(host))?.[1];
  const path = u.pathname.replace(/\/$/, "");
  const label = decodeSafe(host + path + (u.searchParams.has("v") ? `?v=${u.searchParams.get("v")}` : ""));
  if (!site) return { site: host, kind: "other", label };
  if (Number(u.searchParams.get("d")) > 0 && u.searchParams.has("t")) return { site, kind: "clip", label };
  if (site === "Twitch") {
    if (/^\/videos\/\d+/.test(path)) return { site, kind: "stream", label };
    return { site, kind: host === "clips.twitch.tv" ? (path ? "clip" : "other") : /\/clip\//.test(path) ? "clip" : "other", label };
  }
  if (site === "Kick") {
    if (/\/videos?\//.test(path)) return { site, kind: "stream", label };
    return { site, kind: /\/clips?\//.test(path) || u.searchParams.has("clip") ? "clip" : "other", label };
  }
  if (site === "YouTube") {
    const video = u.searchParams.has("v") || (host === "youtu.be" && !!path) || /^\/(shorts|live|embed|clip)\//.test(path);
    return { site, kind: video ? "clip" : "other", label };
  }
  if (site === "TikTok") return { site, kind: /\/video\/|^\/t\//.test(path) || /^v[mt]\./.test(host) ? "clip" : "other", label };
  if (site === "Instagram") return { site, kind: /\/(reels?|p|tv)\//.test(path) ? "clip" : "other", label };
  return { site, kind: /^\/(v|embed\/v)/.test(path) ? "clip" : "other", label };
}

function decodeSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Validates a row from the browser. Returns an error message when it can't be saved. */
export function cleanTodo(raw: unknown): TodoInput | string {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const rawUrl = text(o.url);
  const url = rawUrl ? cleanUrl(rawUrl) : null;
  if (rawUrl && !url) return "That link doesn't look right.";
  const title = text(o.title), note = text(o.note);
  if (title.length > LIMITS.title) return `Keep it under ${LIMITS.title} characters.`;
  if (note.length > LIMITS.note) return `Keep notes under ${LIMITS.note} characters.`;
  if (!title && !url && !note) return "Write something first.";
  return { title: title || null, url, note: note || null };
}
