import { execFile } from "child_process";
import { promisify } from "util";

const execFileP = promisify(execFile);

// Kick's public site API (no key needed) sits behind Cloudflare, which
// fingerprints the TLS handshake: Node's fetch gets a 403 while curl passes.
// So: try fetch first (cheap), and fall back to spawning curl — bundled with
// Windows 10+, macOS, and most Linux — when Cloudflare blocks us.
export const KICK_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HEADERS = {
  "User-Agent": KICK_UA,
  Accept: "application/json",
  "Accept-Language": "en-US,en;q=0.9",
};

export type KickResponse = { status: number; ok: boolean; data: unknown };

async function curlGet(url: string): Promise<KickResponse> {
  const { stdout } = await execFileP(
    "curl",
    [
      "-s", "-w", "\n%{http_code}",
      "-H", `User-Agent: ${KICK_UA}`,
      "-H", "Accept: application/json",
      "-H", "Accept-Language: en-US,en;q=0.9",
      "--max-time", "20",
      url,
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const i = stdout.lastIndexOf("\n");
  const status = Number(stdout.slice(i + 1).trim()) || 0;
  const body = stdout.slice(0, i);
  let data: unknown = null;
  try { data = JSON.parse(body); } catch { /* non-JSON (e.g. a challenge page) */ }
  return { status, ok: status >= 200 && status < 300 && data !== null, data };
}

// Once Cloudflare 403s a fetch, it will keep doing so — remember it for a
// while so bulk scans (hundreds of requests) don't pay a wasted fetch each.
let cfBlockedUntil = 0;

/** GET a Kick API path relative to https://kick.com/api/ — e.g. "v2/channels/xqc". */
export async function kickGet(path: string): Promise<KickResponse> {
  const url = `https://kick.com/api/${path}`;
  if (Date.now() >= cfBlockedUntil) {
    try {
      const res = await fetch(url, { headers: HEADERS, cache: "no-store" });
      if (res.status !== 403) {
        let data: unknown = null;
        try { data = await res.json(); } catch { /* ignore */ }
        return { status: res.status, ok: res.ok && data !== null, data };
      }
      cfBlockedUntil = Date.now() + 10 * 60_000;
    } catch { /* network error — let curl try */ }
  }
  // Cloudflare rejected Node's TLS fingerprint — curl's passes.
  try {
    return await curlGet(url);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/ENOENT/.test(msg)) {
      return { status: 0, ok: false, data: { error: "curl is not installed — needed to reach Kick behind Cloudflare." } };
    }
    return { status: 0, ok: false, data: null };
  }
}

/** Accepts "xqc", "kick.com/xqc", or a full URL — returns the channel slug. */
export function parseKickSlug(input: string): string {
  return String(input).trim()
    .replace(/^(https?:\/\/)?(www\.)?kick\.com\//i, "")
    .split(/[/?#]/)[0]
    .toLowerCase();
}

// ─── Typed lookups (used by Auto-Pilot) ───────────────────────────────────────

/** Thrown when Cloudflare/Kick refuses the request — retry later, not "not found". */
export class KickBlockedError extends Error {
  constructor() { super("Kick blocked the request (Cloudflare). Will retry."); }
}

export type KickChannelInfo = { id: number; slug: string; displayName: string; avatar: string; live: boolean };

export type KickVod = {
  uuid: string;
  livestreamId: number;
  title: string;
  startTime: string;     // ISO
  durationSec: number;
  recording: boolean;    // still live
  thumbnail: string;
};

export type KickTopClip = {
  id: string;
  title: string;
  url: string;           // clip page
  videoUrl: string;      // HLS master playlist of the clip itself
  view_count: number;
  created_at: string;
  duration: number;
  creator_name: string;
  livestreamId: string | null;
};

type RawChannel = {
  id: number; slug: string; livestream?: unknown;
  user?: { username?: string; profile_pic?: string };
};
type RawVod = {
  id?: number; session_title?: string; start_time?: string; duration?: number; is_live?: boolean;
  thumbnail?: string | { src?: string } | null;
  video?: { uuid?: string; is_private?: boolean; is_pruned?: boolean | null };
};
type RawClip = {
  id: string; title?: string; clip_url?: string; video_url?: string; view_count?: number; views?: number;
  created_at: string; duration?: number; livestream_id?: string | number; creator?: { username?: string };
};

function check(res: KickResponse): boolean {
  if (res.status === 404) return false;
  if (res.status === 403 || res.status === 0 || res.status === 429) throw new KickBlockedError();
  if (!res.ok) throw new Error(`Kick returned ${res.status}`);
  return true;
}

/** Channel info, or null when no such channel. */
export async function getKickChannel(slugInput: string): Promise<KickChannelInfo | null> {
  const slug = parseKickSlug(slugInput);
  if (!slug) return null;
  const res = await kickGet(`v2/channels/${encodeURIComponent(slug)}`);
  if (!check(res)) return null;
  const ch = res.data as RawChannel;
  return {
    id: ch.id, slug: ch.slug || slug,
    displayName: ch.user?.username || ch.slug || slug,
    avatar: ch.user?.profile_pic || "",
    live: !!ch.livestream,
  };
}

/** The channel's past broadcasts, newest first (a live one is flagged `recording`). */
export async function getKickVods(slugInput: string): Promise<{ channel: KickChannelInfo; vods: KickVod[] } | null> {
  const channel = await getKickChannel(slugInput);
  if (!channel) return null;
  const res = await kickGet(`v2/channels/${encodeURIComponent(channel.slug)}/videos`);
  if (!check(res)) return { channel, vods: [] };
  const items = (Array.isArray(res.data) ? res.data : []) as RawVod[];
  const vods = items
    .filter((v) => v.video?.uuid && !v.video.is_private && !v.video.is_pruned && v.start_time)
    .map((v) => ({
      uuid: v.video!.uuid!,
      livestreamId: Number(v.id) || 0,
      title: v.session_title || "Untitled stream",
      // Kick sends "2026-06-11 22:11:43" — UTC without a zone marker.
      startTime: `${v.start_time!.replace(" ", "T")}Z`,
      durationSec: Math.round((v.duration ?? 0) / 1000),
      recording: !!v.is_live,
      thumbnail: typeof v.thumbnail === "string" ? v.thumbnail : v.thumbnail?.src ?? "",
    }))
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
  return { channel, vods };
}

/** Most-viewed clips of the last day / week. */
export async function getKickTopClips(slugInput: string, windowDays: 1 | 7, limit = 40): Promise<{ channel: KickChannelInfo; clips: KickTopClip[] } | null> {
  const channel = await getKickChannel(slugInput);
  if (!channel) return null;
  const time = windowDays === 7 ? "week" : "day";
  const raw: RawClip[] = [];
  let cursor = "0";
  for (let page = 0; page < 3 && raw.length < limit; page++) {
    const res = await kickGet(`v2/channels/${encodeURIComponent(channel.slug)}/clips?cursor=${encodeURIComponent(cursor)}&sort=view&time=${time}`);
    if (!res.ok) { if (raw.length) break; check(res); break; }
    const data = res.data as { clips?: RawClip[]; nextCursor?: string };
    const batch = data.clips ?? [];
    raw.push(...batch);
    if (!data.nextCursor || batch.length === 0) break;
    cursor = data.nextCursor;
  }
  const clips = raw
    .filter((c) => c.video_url || c.clip_url)
    .slice(0, limit)
    .map((c) => ({
      id: c.id,
      title: c.title || "Untitled clip",
      url: `https://kick.com/${channel.slug}/clips/${c.id}`,
      videoUrl: (c.video_url || c.clip_url)!,
      view_count: c.view_count ?? c.views ?? 0,
      created_at: c.created_at,
      duration: Math.round(c.duration || 0),
      creator_name: c.creator?.username || "",
      livestreamId: c.livestream_id != null ? String(c.livestream_id) : null,
    }));
  return { channel, clips };
}
