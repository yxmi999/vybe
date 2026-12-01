// Mass-posting targets shared by Compose, Auto-Pilot and their APIs (no
// server imports, safe in the browser).

/** One account a clip goes to, and how long after the release slot. */
export type PostTarget = { accountId: number; offsetMin: number };

/** Platforms the scheduler can publish a video to without the user present. */
export const VIDEO_PLATFORMS = ["youtube", "instagram", "tiktok", "twitter"] as const;

export const PLATFORM_LABEL: Record<string, string> = {
  youtube: "YouTube", instagram: "Instagram", tiktok: "TikTok", twitter: "X",
};

/** What the video becomes on each platform. */
export const PLATFORM_FORMAT: Record<string, string> = {
  youtube: "Short", instagram: "Reel", tiktok: "Draft in TikTok", twitter: "Video post",
};

export const CAPTION_LIMIT: Record<string, number> = {
  twitter: 280, tiktok: 2200, instagram: 2200, youtube: 5000,
};

/** Stagger choices, in minutes after the release slot. */
export const OFFSET_CHOICES = [0, 15, 30, 60, 120, 240, 480, 720, 1440] as const;
export const MAX_TARGETS = 8;

export function offsetLabel(min: number): string {
  if (!min) return "Same time";
  if (min < 60) return `+${min} min`;
  if (min % 1440 === 0) return `+${min / 1440} day${min === 1440 ? "" : "s"}`;
  if (min % 60 === 0) return `+${min / 60} h`;
  return `+${Math.floor(min / 60)} h ${min % 60} min`;
}

/**
 * A pilot's targets: the JSON list when present, else the legacy single
 * target account at +0. Drops malformed entries and duplicates.
 */
export function parseTargets(raw: string | null | undefined, fallbackAccountId?: number | null): PostTarget[] {
  let list: unknown = null;
  if (raw) { try { list = JSON.parse(raw); } catch { /* fall through */ } }
  const out: PostTarget[] = [];
  const seen = new Set<number>();
  if (Array.isArray(list)) {
    for (const t of list) {
      const accountId = Number((t as PostTarget)?.accountId);
      if (!Number.isInteger(accountId) || accountId <= 0 || seen.has(accountId)) continue;
      seen.add(accountId);
      out.push({ accountId, offsetMin: clampOffset((t as PostTarget).offsetMin) });
    }
  }
  if (out.length === 0 && fallbackAccountId) out.push({ accountId: fallbackAccountId, offsetMin: 0 });
  return out.slice(0, MAX_TARGETS);
}

export function clampOffset(v: unknown): number {
  const n = Math.round(Number(v) || 0);
  return Math.max(0, Math.min(7 * 1440, n));
}

/** Fit a caption to a platform's limit, cutting at a word boundary. */
export function fitCaption(text: string, platform: string): string {
  const limit = CAPTION_LIMIT[platform] ?? 5000;
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const sp = cut.lastIndexOf(" ");
  return (sp > limit * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + "…";
}
