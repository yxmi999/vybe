import { matchesKeywordList, whichKeywords } from "./keyword-match";

// Shared chat-spike highlight detection, used by the Kick and Twitch
// VOD-scanning routes. Both sample chat rate across a VOD's timeline; the
// spikes — boosted when chat is spamming hype — are the clippable moments.

// Emote spam and hype phrases that mark a clippable moment. Kick renders
// emotes as "[emote:123:KEKW]" so matching the name catches both forms.
// Celebration emotes (Clap / EZ Clap / peepoClap / PogU / catJAM / LETSGO…)
// count too — they're how chat cheers a win.
const HYPE_RE = /KEKW|OMEGALUL|LULW?|LMF?A+O+|WTF|NO ?WAY|INSANE|HOLY|POGG?(ERS|U)?|PEPELAUGH|ICANT|HUH+|COOKED|CLAP|\bEZ\b|CATJAM|LETS+ ?GO+|GIGACHAD|HYPE|😂|💀|👏|🔥|🎉|💰/i;
const W_SPAM_RE = /^[wW]+$/;

// An explicit ask for chat to clip THIS moment — the strongest human signal a
// moment is clip-worthy (much stronger than generic hype). Covers the `!clip`
// chat command (Twitch/Kick), "clip it/that/this", "clipped/clippable",
// "someone/pls/mods clip", "need(s) a clip", and "clip pls/now/asap". Kept
// deliberately request-shaped so it doesn't fire on "nice clip" / "that clip".
const CLIP_REQ_RE = /(?:^|\s)!clips?\b|\bclip(?:\s+(?:it|that|this|him|her|them))\b|\bclip(?:ped|able)\b|\b(?:someone|somebody|some1|pls|plz|please|mods?)\s+clip\b|\bneed(?:s|ed)?\s+(?:a\s+)?clip\b|\bclip\s+(?:pls|plz|please|now|asap)\b/i;

export function isHype(content: string): boolean {
  return HYPE_RE.test(content) || W_SPAM_RE.test(content.trim());
}

/** True when a message is asking for the moment to be clipped (incl. `!clip`). */
export function isClipRequest(content: string): boolean {
  return CLIP_REQ_RE.test(content);
}

// Signal weights for window scoring (shared by the Twitch + Kick scorers so
// they rank moments the same way). A hype message counts double a plain one; an
// explicit clip request counts far more — it's chat literally voting "clip this".
export const HYPE_WEIGHT = 2;
export const CLIP_REQUEST_WEIGHT = 5;
// A chat message mentioning one of the user's own requested keywords — weighted
// even heavier than a generic clip request, since it's a direct match against
// what the user explicitly said they're looking for.
export const KEYWORD_WEIGHT = 6;

// How much of the VOD's own "typical strong chat moment" scale one maxed-out
// audio-energy spike is worth when added into a candidate's base score
// (src/lib/audio-signal.ts). Chat is an explicit human signal; audio is more
// prone to false positives (game SFX, music), so it's weighted below 1.
export const AUDIO_SIGNAL_WEIGHT = 0.8;
// Max gap (seconds) to treat a chat-driven peak and an audio-driven peak as
// the same real-world moment rather than two separate candidates.
export const AUDIO_MERGE_WINDOW_SEC = 20;
// Cap on how many shortlist candidates get the AI reaction check
// (src/lib/reaction-verify.ts), independent of how many moments were
// requested — keeps the shortlist-only cost/latency bound tight.
export const MAX_REACTION_CHECKS = 8;
// Max fractional score boost a confirmed reaction (laughter/crowd cheer/etc)
// gives at intensity 100, applied in resortShortlist().
export const REACTION_BOOST = 0.5;

/**
 * Does a chat message mention any of the keywords? Fuzzy in the ways chat
 * writes (caps, stretched letters, plurals, glued phrases, emotes,
 * multipliers like "1000x") — see ./keyword-match.
 */
export function matchesKeywords(content: string, keywords: string[]): boolean {
  return matchesKeywordList(content, keywords);
}
export { whichKeywords };

/**
 * Parse a user-supplied keyword list (array or comma-separated string) into a
 * trimmed, deduped, capped list. Blank entries are dropped; capped at 16 (room
 * for a keyword pack plus a few of your own) so a pasted paragraph can't blow
 * up per-window scoring or the transcript-check pass.
 */
export function parseKeywords(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const k = String(item ?? "").trim();
    if (!k || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    out.push(k);
    if (out.length >= 16) break;
  }
  return out;
}

/** Strip emote markup and trim for display in the UI. */
export function cleanMessage(content: string): string {
  return content.replace(/\[emote:\d+:(\w+)\]/g, "$1").replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * How sharply the window at `idx` rises above its local surroundings. A sharp,
 * isolated spike (a real event) scores high; a broad plateau ("chat was just
 * busy for ten minutes") scores ~1. Used as a multiplier so fusion favours
 * moments that actually stand out, not stretches of sustained activity.
 * Returns a bounded factor in [1, 2.5].
 */
export function sharpnessFactor(smoothed: number[], idx: number, radius = 6): number {
  let sum = 0, c = 0;
  for (let j = idx - radius; j <= idx + radius; j++) {
    if (j >= 0 && j < smoothed.length && j !== idx) { sum += smoothed[j]; c++; }
  }
  if (c === 0) return 1;
  const localMean = sum / c;
  if (localMean <= 0) return 2.5;
  return Math.max(1, Math.min(2.5, smoothed[idx] / localMean));
}

/** Median of a numeric list (robust baseline for "this VOD's normal level"). */
export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Fuse a moment's raw chat rate with its quality signals: how sharply it spikes
 * above its surroundings, how hype-dense the chat is, whether chat explicitly
 * asked to clip it, and whether chat mentioned one of the user's requested
 * keywords. A sharp, hype-heavy, clip-requested, keyword-matching moment
 * outranks one that's merely fast. `clipRatio`/`keywordRatio` are each 0 by
 * default — keeps the basic rate×sharpness×hype behaviour unchanged.
 */
export function fuse(rateScore: number, sharpness: number, hypeRatio: number, clipRatio = 0, keywordRatio = 0): number {
  return rateScore * sharpness * (1 + hypeRatio) * (1 + clipRatio * 3) * (1 + keywordRatio * 4);
}

/**
 * Damping for chatter diversity: the same message rate means much more coming
 * from forty different people than from three spammers (or one bot) flooding.
 * Uses the share of distinct authors among messages with a known author, on a
 * sqrt curve so normal hype walls (people repeat themselves when excited,
 * ratio ~0.4-0.7) are barely touched while true low-diversity spam sinks.
 * Returns 1 (neutral) when author data is missing for most of the window, so
 * sources that don't expose usernames rank exactly as before.
 */
export function uniqueChatterFactor(authors: (string | null | undefined)[]): number {
  const known = authors.filter((a): a is string => !!a);
  if (known.length === 0 || known.length < authors.length / 2) return 1;
  const ratio = new Set(known).size / known.length;
  return 0.5 + 0.5 * Math.sqrt(ratio);
}

/**
 * How far a value rises above the baseline. Infinity when there's no baseline
 * but the value is real (any activity in a silent VOD genuinely stands out); 0
 * when the value itself is empty.
 */
export function lift(value: number, baseline: number): number {
  if (baseline > 0) return value / baseline;
  return value > 0 ? Infinity : 0;
}

/** Smooth so a single noisy window doesn't outrank a sustained spike. */
export function smooth(counts: number[]): number[] {
  return counts.map((c, i) => {
    const prev = counts[i - 1] ?? c;
    const next = counts[i + 1] ?? c;
    return (prev + 2 * c + next) / 4;
  });
}

/**
 * Indices of the strongest local maxima, best first, no two closer than
 * minGap (in the same units as offsets).
 */
export function pickPeaks(smoothed: number[], offsets: number[], minGap: number, max: number): number[] {
  const byScore = smoothed
    .map((s, i) => ({ i, s }))
    .filter(({ i, s }) => s > 0 && s >= (smoothed[i - 1] ?? 0) && s >= (smoothed[i + 1] ?? 0))
    .sort((a, b) => b.s - a.s);

  const picked: number[] = [];
  for (const { i } of byScore) {
    if (picked.length >= max) break;
    if (picked.every((j) => Math.abs(offsets[j] - offsets[i]) >= minGap)) picked.push(i);
  }
  return picked;
}

/** p-th percentile (0..100) of a numeric list, linearly interpolated. */
export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

/**
 * Min-max normalize to [0, 1], clipping the top/bottom `clipPct` fraction
 * first so a single outlier (one silent gap, one spam wall) doesn't squash
 * the rest of the series into a narrow band.
 */
export function normalize01(xs: number[], clipPct = 0.02): number[] {
  if (xs.length === 0) return [];
  const s = [...xs].sort((a, b) => a - b);
  const lo = s[Math.floor(s.length * clipPct)] ?? s[0];
  const hi = s[Math.ceil(s.length * (1 - clipPct)) - 1] ?? s[s.length - 1];
  const range = hi - lo;
  if (range <= 0) return xs.map(() => 0);
  return xs.map((v) => Math.max(0, Math.min(1, (v - lo) / range)));
}

/** Index of the offset closest to `t` in a sorted offsets array. */
export function nearestIndex(offsets: number[], t: number): number {
  let lo = 0, hi = offsets.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] < t) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(offsets[lo - 1] - t) <= Math.abs(offsets[lo] - t)) return lo - 1;
  return lo;
}

export type MergedCandidate = { t: number; fromChat: boolean; fromAudio: boolean };

/**
 * Union two independently-picked peak-time lists into one candidate set,
 * merging times that land within `mergeWindowSec` of each other (kept once,
 * tagged with which channel(s) it came from) so a chat spike and an audio
 * spike for the same real event don't produce two overlapping suggestions.
 */
export function mergeCandidateTimes(
  chatTimes: number[],
  audioTimes: number[],
  mergeWindowSec: number,
): MergedCandidate[] {
  const merged: MergedCandidate[] = chatTimes.map((t) => ({ t, fromChat: true, fromAudio: false }));
  for (const at of audioTimes) {
    const near = merged.find((m) => Math.abs(m.t - at) <= mergeWindowSec);
    if (near) near.fromAudio = true;
    else merged.push({ t: at, fromChat: false, fromAudio: true });
  }
  return merged;
}

/**
 * Greedy top-N selection over an already-scored, sparse candidate list,
 * enforcing a minimum time gap between picks — the sparse-list counterpart
 * to pickPeaks (which operates on a dense, evenly-sampled series).
 */
export function pickTopSpaced<T extends { t: number }>(
  candidates: T[],
  score: (c: T) => number,
  minGap: number,
  max: number,
): T[] {
  const ranked = [...candidates].sort((a, b) => score(b) - score(a));
  const picked: T[] = [];
  for (const c of ranked) {
    if (picked.length >= max) break;
    if (picked.every((p) => Math.abs(p.t - c.t) >= minGap)) picked.push(c);
  }
  return picked;
}

/**
 * The single final ordering pass over a shortlist once optional verification
 * passes have tagged it. Keyword confirmation stays the strongest signal (a
 * direct match against what the user explicitly asked for) and buckets
 * first; reaction confirmation acts as a continuous score multiplier within/
 * across that bucket rather than its own partition, so it differentiates
 * without a second blunt "float to top" flattening real score gaps.
 */
export function resortShortlist<T extends {
  score: number; keywordMatch?: boolean; keywordHit?: boolean; keywordShouted?: boolean; keywordLoudness?: number;
  reactionConfirmed?: boolean; reactionIntensity?: number;
}>(moments: T[]): T[] {
  return moments
    .map((m) => ({
      m,
      // Louder keywords rank higher within a bucket (+10% per dB over normal).
      boosted: m.score
        * (1 + (m.reactionConfirmed ? REACTION_BOOST * (m.reactionIntensity ?? 0) / 100 : 0))
        * (m.keywordMatch ? 1 + Math.max(0, m.keywordLoudness ?? 0) / 10 : 1),
      // Screamed on stream > said on stream > mentioned in chat > neither.
      kw: m.keywordShouted ? 3 : m.keywordMatch ? 2 : m.keywordHit ? 1 : 0,
    }))
    .sort((a, b) => (b.kw - a.kw) || (b.boosted - a.boosted))
    .map(({ m }) => m);
}

export async function pMap<T, R>(items: T[], fn: (x: T) => Promise<R>, limit: number): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * Keyword-driven candidates: the sampled windows where chat mentions the
 * user's keywords most, as times. Merged with the chat-rate peaks so a moment
 * chat talks about ("BIG WIN", "1000x") is considered even when chat isn't
 * unusually fast there. Empty without keywords or keyword chat.
 */
export function keywordPeakTimes(
  series: { keywordRatio: number; msgsPer5: number }[],
  offsets: number[],
  minGap: number,
  max: number,
): number[] {
  const hits = series.map((x) => x.keywordRatio * Math.max(1, x.msgsPer5));
  if (!hits.some((h) => h > 0)) return [];
  return pickPeaks(smooth(hits), offsets, minGap, max).map((i) => offsets[i]);
}

/** Union of peak-time lists, dropping any time within `window` of one already kept. */
export function unionTimes(primary: number[], extra: number[], window: number): number[] {
  const out = [...primary];
  for (const t of extra) if (out.every((u) => Math.abs(u - t) > window)) out.push(t);
  return out;
}

// ── Area scoring ─────────────────────────────────────────────────────────────
// Benchmarked against viewer-made Twitch clips (scripts/bench-detection.ts):
// among a VOD's busiest stretches, the ones viewers clip are the ones where
// chat stays fast for a while (not one 4-second snapshot), from MANY different
// chatters, writing in caps. Hype emotes, copy-pasta and stream loudness did
// not separate clipped stretches from unclipped ones, so they're left out.

/** Half-width (s) of the stretch of chat an area is judged on. */
export const AREA_RADIUS_SEC = 60;

/** Shouted message: 3+ characters, has letters, all caps ("NO WAY", "LETS GOOO"). */
export function isShouted(text: string): boolean {
  const t = text.trim();
  return t.length >= 3 && /[A-Z]/.test(t) && t === t.toUpperCase();
}

/** Share of a page's messages that are shouted. */
export function shoutShare(page: { text: string }[]): number {
  return page.length ? page.filter((m) => isShouted(m.text)).length / page.length : 0;
}

/** Messages per second of one replay page (span floored at 1s). */
export function pageRate(page: { offset: number }[]): number {
  if (page.length === 0) return 0;
  return page.length / Math.max(1, page[page.length - 1].offset - page[0].offset);
}

/**
 * How clip-worthy a stretch of chat is: its mean message rate (relative to
 * the VOD's typical rate) × the share of distinct chatters × (1 + the share
 * of shouted messages). `pages` are the chat samples read inside it, each with
 * its message rate (msgs/s) — Twitch pages via pageRate, Kick's fixed 5s
 * windows as count / 5.
 */
export function areaScore(pages: { rate: number; msgs: { text: string; author?: string }[] }[], baseRate: number): number {
  const live = pages.filter((p) => p.msgs.length > 0);
  if (live.length === 0) return 0;
  const meanRate = live.reduce((s, p) => s + p.rate, 0) / live.length;
  const msgs = live.flatMap((p) => p.msgs);
  const shouted = msgs.filter((m) => isShouted(m.text)).length / msgs.length;
  const authors = msgs.map((m) => m.author).filter((a): a is string => !!a);
  const distinct = authors.length ? new Set(authors).size / authors.length : 1;
  return (meanRate / Math.max(baseRate, 0.01)) * distinct * (1 + shouted);
}

// ── Viewer clips ─────────────────────────────────────────────────────────────
// A clip a viewer already cut from the VOD is the most direct evidence of a
// moment worth clipping. Several viewers often clip the same moment, so
// overlapping clips are one moment and their views add up.

/** Clips with fewer views than this are noise (test clips, a viewer's friend). */
export const MIN_VIEWER_CLIP_VIEWS = 10;

export type ClippedMoment = { t: number; views: number; clips: number };

/**
 * Group viewer clips into moments: clips whose middles are within `mergeSec`
 * of a group's first clip join it. A moment sits at the view-weighted middle
 * of its clips. Best (most viewed) first.
 */
export function clippedMoments(
  clips: { offset: number; duration: number; views: number }[],
  mergeSec = 60,
  minViews = MIN_VIEWER_CLIP_VIEWS,
): ClippedMoment[] {
  const mids = clips
    .filter((c) => c.views >= minViews)
    .map((c) => ({ mid: c.offset + c.duration / 2, views: c.views }))
    .sort((a, b) => a.mid - b.mid);
  const groups: { anchor: number; items: typeof mids }[] = [];
  for (const m of mids) {
    const g = groups[groups.length - 1];
    if (g && m.mid - g.anchor <= mergeSec) g.items.push(m);
    else groups.push({ anchor: m.mid, items: [m] });
  }
  return groups
    .map(({ items }) => {
      const views = items.reduce((s, x) => s + x.views, 0);
      return { t: Math.round(items.reduce((s, x) => s + x.mid * x.views, 0) / views), views, clips: items.length };
    })
    .sort((a, b) => b.views - a.views);
}

/** Ranking score for the shortlist: a chat keyword mention is a strong, explicit vote. */
export const KEYWORD_HIT_BOOST = 3;
