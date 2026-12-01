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
type RawResponse = { status: number; body: string };

async function curlRaw(url: string, init: { method?: string; body?: string; accept?: string } = {}): Promise<RawResponse> {
  const args = [
    "-s", "-w", "\n%{http_code}",
    "-H", `User-Agent: ${KICK_UA}`,
    "-H", `Accept: ${init.accept ?? "application/json"}`,
    "-H", "Accept-Language: en-US,en;q=0.9",
    "--max-time", "20",
  ];
  if (init.method && init.method !== "GET") args.push("-X", init.method);
  if (init.body != null) args.push("-H", "Content-Type: application/json", "--data-binary", init.body);
  args.push(url);
  const { stdout } = await execFileP("curl", args, { maxBuffer: 16 * 1024 * 1024 });
  const i = stdout.lastIndexOf("\n");
  return { status: Number(stdout.slice(i + 1).trim()) || 0, body: stdout.slice(0, i) };
}

// Once Cloudflare 403s a fetch, it will keep doing so — remember it for a
// while so bulk scans (hundreds of requests) don't pay a wasted fetch each.
let cfBlockedUntil = 0;

/**
 * Request a Kick URL as raw text: Node's fetch first (cheap), curl when
 * Cloudflare rejects Node's TLS fingerprint. Kick's newer web.kick.com API
 * blocks Node outright, so those calls go straight to curl.
 */
export async function kickFetchText(url: string, init: { method?: string; body?: string; accept?: string } = {}): Promise<RawResponse> {
  const nodeBlocked = /(^|\.)web\.kick\.com$/i.test(new URL(url).hostname);
  if (!nodeBlocked && Date.now() >= cfBlockedUntil) {
    try {
      const res = await fetch(url, {
        method: init.method ?? "GET",
        headers: { ...HEADERS, Accept: init.accept ?? HEADERS.Accept, ...(init.body != null ? { "Content-Type": "application/json" } : {}) },
        body: init.body,
        cache: "no-store",
      });
      if (res.status !== 403) return { status: res.status, body: await res.text().catch(() => "") };
      cfBlockedUntil = Date.now() + 10 * 60_000;
    } catch { /* network error — let curl try */ }
  }
  try {
    return await curlRaw(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/ENOENT/.test(msg)) throw new Error("curl is not installed — needed to reach Kick behind Cloudflare.");
    return { status: 0, body: "" };
  }
}

async function kickJson(url: string, init: { method?: string; body?: string } = {}): Promise<KickResponse> {
  let raw: RawResponse;
  try {
    raw = await kickFetchText(url, init);
  } catch (err) {
    return { status: 0, ok: false, data: { error: err instanceof Error ? err.message : String(err) } };
  }
  let data: unknown = null;
  try { data = JSON.parse(raw.body); } catch { /* non-JSON (e.g. a challenge page) */ }
  return { status: raw.status, ok: raw.status >= 200 && raw.status < 300 && data !== null, data };
}

/** GET a Kick API path relative to https://kick.com/api/ — e.g. "v2/channels/xqc". */
export function kickGet(path: string): Promise<KickResponse> {
  return kickJson(`https://kick.com/api/${path}`);
}

/** Kick's newer web API (https://web.kick.com/api/…) — VOD lists and playback. */
export function kickWeb(path: string, body?: unknown): Promise<KickResponse> {
  return kickJson(`https://web.kick.com/api/${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
}

export type KickPlayback = {
  vodUrl: string;          // HLS master playlist
  title: string;
  channelId: number;
  channelName: string;
  durationSec: number;
  thumbnail: string;
};

/**
 * A VOD's playable source. Kick retired GET /api/v1/video/{uuid} (it now 405s);
 * the player asks web.kick.com for a playback session instead, keyed by the
 * VOD id from the web API's video list.
 */
export async function getKickPlayback(vodId: string): Promise<KickPlayback> {
  const res = await kickWeb(`v1/stream/${encodeURIComponent(vodId)}/playback`, {
    video_player: { player: {} }, video_session: {}, user_session: { non_personalised_ads: true },
  });
  const d = res.data as {
    data?: { type?: string; details?: string };
    playback_url?: { vod?: string; thumbnail?: string };
    video_session?: { creator_id?: string; video_series?: string; video_title?: string; video_duration?: number };
  } | null;
  if (res.status === 404 || d?.data?.type === "NOT_FOUND") {
    throw new Error("VOD not found on Kick — it may have been deleted. Reload the VOD list and try again.");
  }
  if (res.status === 403 || res.status === 0) throw new KickBlockedError();
  if (!res.ok) throw new Error(`Kick returned ${res.status} for the VOD lookup`);
  const vodUrl = d?.playback_url?.vod;
  if (!vodUrl) throw new Error("This VOD has no playable source (it may be expired or subscriber-only).");
  const vs = d?.video_session ?? {};
  return {
    vodUrl,
    title: vs.video_title || "Stream highlight",
    channelId: Number(vs.creator_id) || 0,
    channelName: vs.video_series || "",
    durationSec: Number(vs.video_duration) || 0,
    // playback_url.thumbnail is a sprite-sheet template ("…-{index}.webp") — not usable as-is.
    thumbnail: /\{index\}/.test(d?.playback_url?.thumbnail ?? "") ? "" : d?.playback_url?.thumbnail || "",
  };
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
  uuid: string;          // web-API VOD id (what getKickPlayback takes)
  views: number;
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
// web.kick.com/api/v1/channels/{id}/videos — the VOD ids the playback API takes.
type RawVod = {
  id?: string; title?: string; start_time?: string; duration?: number; is_live?: boolean;
  status?: string; viewer_count?: number; thumbnail?: { src?: string } | null;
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
  // The old kick.com/api/v2/…/videos list still answers, but its video uuids
  // no longer resolve to a playable source — the web API's ids do.
  const res = await kickWeb(`v1/channels/${channel.id}/videos`);
  if (!check(res)) return { channel, vods: [] };
  const body = res.data as { data?: RawVod[] } | RawVod[];
  const items = (Array.isArray(body) ? body : body?.data ?? []) as RawVod[];
  const vods = items
    .filter((v) => v.id && v.start_time && (v.status ?? "public") === "public")
    .map((v) => ({
      uuid: v.id!,
      views: Number(v.viewer_count) || 0,
      title: v.title || "Untitled stream",
      startTime: new Date(Date.parse(v.start_time!.includes("T") ? v.start_time! : `${v.start_time!.replace(" ", "T")}Z`)).toISOString(),
      durationSec: Math.round(v.duration ?? 0),   // seconds in the web API
      recording: !!v.is_live,
      thumbnail: v.thumbnail?.src ?? "",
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
