// The last step of a Twitch/Kick VOD scan, shared so both platforms rank the
// same way. With keywords: a bigger pool of candidates (chat spikes, keyword
// chat and loud audio) is listened to first — was a keyword said, and was it
// SCREAMED? — then the best `want` survive. The AI reaction check on the
// shortlist is off unless REACTION_CHECK=on (see reactionCheckEnabled).
import { resortShortlist } from "./chat-highlights";
import { tagKeywordMatches } from "./keyword-verify";
import { tagReactions } from "./reaction-verify";
import type { VodPlatform } from "./vod-extract";
import type { HighlightMoment } from "./twitch-highlights";

/**
 * How far into a scan (ms) the AI checks may still START a new item. Each
 * check cuts a VOD section and calls a model (up to ~40s), and keyword hunts
 * run up to 16 of them after 2-3 min of chat/audio scanning — so past this
 * point the remaining moments keep their chat/audio ranking instead of the
 * scan overrunning the 300s route limit.
 */
export const FINALIZE_START_BY_MS = 245_000;

/**
 * The AI reaction check (laugh / cheer / gasp on each shortlisted moment) is
 * OFF by default. Benchmarked on 14 Twitch VODs (scripts/bench-detection.ts
 * --ai): it cost 46-84s and API credits per scan, confirmed only 16 of 112
 * moments, and no way of ranking by its verdict changed which moments users
 * got. Set REACTION_CHECK=on to turn it back on.
 */
export function reactionCheckEnabled(): boolean {
  return /^(on|1|true)$/i.test(process.env.REACTION_CHECK ?? "");
}

/** Candidates listened to for keywords per scan (each is a ~20s cut + transcription). */
export const VOICE_POOL = 16;

/** How many candidates to carry into finalizeHighlights for a scan wanting `want`. */
export function poolSize(want: number, keywords: string[]): number {
  return keywords.length ? Math.max(want, Math.min(VOICE_POOL, want * 2)) : want;
}

export async function finalizeHighlights(
  platform: VodPlatform,
  ref: string | undefined,
  pool: HighlightMoment[],
  want: number,
  keywords: string[],
  streamBaselineDb?: number | null,
  // Epoch ms after which no new AI check starts (see FINALIZE_START_BY_MS).
  deadline?: number,
): Promise<HighlightMoment[]> {
  let top = pool;
  if (keywords.length > 0 && ref) {
    const tagged = await tagKeywordMatches(platform, ref, pool, keywords, 4, { streamBaselineDb, deadline });
    top = resortShortlist(tagged);
  }
  top = top.slice(0, want);
  const reacted = ref && reactionCheckEnabled() ? await tagReactions(platform, ref, top, 3, deadline) : top;
  const combined = top.map((m, i) => ({ ...m, ...reacted[i] }));
  return resortShortlist(combined).map((m, idx) => ({ ...m, rank: idx + 1 }));
}

/**
 * Median of a whole-VOD loudness scan — "the stream's typical loud level".
 * The scan fills windows it never measured (silence, or past a timeout on a
 * long VOD) with its quietest value, so those are dropped; with too little
 * real coverage, or an implausibly quiet result, there's no baseline (the
 * scream check then compares against the streamer's speech in the clip only).
 */
export function streamBaseline(levels: number[] | undefined | null): number | null {
  const all = (levels ?? []).filter(Number.isFinite);
  if (all.length === 0) return null;
  const floor = Math.min(...all);
  const real = all.filter((v) => v > floor + 0.01).sort((a, b) => a - b);
  if (real.length < Math.max(20, all.length * 0.3)) return null;
  const med = real[real.length >> 1];
  return med > -60 ? med : null;
}
