// Twitch VOD highlight scanning — extracted so both the interactive route
// (/api/auto-clipper/twitch-vod-highlights) and the Auto-Pilot engine can run
// the exact same detection.
//
// Twitch's chat-replay GQL query returns ~50 comments forward from an offset,
// each stamped with its exact second in the VOD. The time those comments span
// gives the chat rate at that point: 50 comments in 4 seconds is a hype wall,
// 50 comments in 3 minutes is dead chat. GQL accepts batched operations, so we
// sample the whole timeline with a handful of HTTP requests.
//
// Chat alone is a proxy, though — it reacts on a delay, and a low-viewer VOD
// may never generate enough messages to spike at all. A second, independent
// signal (src/lib/audio-signal.ts) scans the VOD's own audio loudness across
// the whole timeline for real crowd/streamer reactions, and both channels are
// combined additively before quality-boosting so an audio-only moment (or a
// chat-only one) can still surface — see mergeCandidateTimes/fuse below.
import { getChatPages, getVodClips, type ChatSample, type VodClip } from "./twitch-gql";
import {
  isHype, isClipRequest, matchesKeywords, cleanMessage, smooth, pickPeaks, median,
  uniqueChatterFactor, HYPE_WEIGHT, CLIP_REQUEST_WEIGHT, KEYWORD_WEIGHT,
  normalize01, nearestIndex, pickTopSpaced,
  keywordPeakTimes, unionTimes, whichKeywords, KEYWORD_HIT_BOOST, AUDIO_MERGE_WINDOW_SEC,
  areaScore, pageRate, shoutShare, AREA_RADIUS_SEC, clippedMoments,
} from "./chat-highlights";
import { finalizeHighlights, poolSize, streamBaseline, FINALIZE_START_BY_MS } from "./highlight-finalize";
import { scanVodAudioEnergy, type LoudnessScan } from "./audio-signal";

const MAX_SAMPLES = 560;   // what ~5 pages/s fits in the budget: one per ~64s on a 10h VOD
const MAX_SAMPLES_KEYWORDS = 640; // denser when hunting keywords (budget-bound)
const BATCH = 10;          // GQL operations per HTTP request

export type HighlightMoment = {
  rank: number;
  t: number;               // VOD-relative seconds of the moment
  score: number;
  msgsPer5: number;
  sampleMessages: string[];
  clipRequested?: boolean; // chat explicitly asked to clip this moment (!clip / "clip it")
  keywordHit?: boolean;        // chat mentioned one of the requested keywords
  keywordMatch?: boolean;      // transcript-confirmed: a keyword was actually said
  matchedKeywords?: string[];  // which requested keywords were confirmed
  chatKeywords?: string[];     // which requested keywords chat used around this moment
  keywordShouted?: boolean;    // a keyword was SCREAMED (voice spike on the word itself)
  shoutedKeywords?: string[];  // which ones
  keywordLoudness?: number;    // dB the loudest keyword was above the streamer's normal level
  audioLevel?: number;         // 0-100 normalized audio energy near this moment (absent if the audio pass failed)
  audioSpike?: boolean;        // this candidate came from an audio spike with little/no chat contribution
  viewerClips?: number;        // viewers already clipped this moment (how many clips)
  viewerClipViews?: number;    // …and how many views those clips got
  reactionKind?: string;       // AI-classified reaction ("laughter", "crowd_cheer", "shock_gasp", "hype_yelling", "none")
  reactionIntensity?: number;  // 0-100
  reactionConfirmed?: boolean; // genuine reaction confirmed by the AI audio check
};

export type ScanResult =
  | {
      ok: true;
      moments: HighlightMoment[];
      scanned: number;
      stepSec: number;
      // Median chat rate (msgs/5s) across the whole VOD — the "normal level" the
      // engine measures each moment against to decide it's a genuine spike and
      // not just the loudest point of a quiet stream.
      baselineMsgsPer5: number;
    }
  | { ok: false; status: number; error: string };

type PageScore = {
  score: number; msgsPer5: number; hypeRatio: number; clipRatio: number; clipRequested: boolean;
  keywordRatio: number; keywordHit: boolean;
};

const ZERO_SCORE: PageScore = { score: 0, msgsPer5: 0, hypeRatio: 0, clipRatio: 0, clipRequested: false, keywordRatio: 0, keywordHit: false };

/**
 * Rate score (msgs/5s) boosted by three signal channels: hype spam (counted
 * double), explicit clip requests (counted heavily — chat voting "clip this"),
 * and mentions of the user's own requested keywords (counted heaviest — a
 * direct match against what they said they're looking for). Also returns each
 * channel's share of the window for fusion.
 */
function scorePage(page: ChatSample[], keywords: string[] = []): PageScore {
  if (page.length < 2) {
    const clip = page.some((m) => isClipRequest(m.text));
    const kw = page.some((m) => matchesKeywords(m.text, keywords));
    return {
      score: page.length, msgsPer5: page.length, hypeRatio: 0, clipRatio: clip ? 1 : 0, clipRequested: clip,
      keywordRatio: kw ? 1 : 0, keywordHit: kw,
    };
  }
  const span = Math.max(1, page[page.length - 1].offset - page[0].offset);
  const per5 = (page.length * 5) / Math.max(span, 5);
  const hypeCount = page.filter((m) => isHype(m.text)).length;
  const clipCount = page.filter((m) => isClipRequest(m.text)).length;
  const keywordCount = page.filter((m) => matchesKeywords(m.text, keywords)).length;
  const hypePer5 = (hypeCount * 5) / Math.max(span, 5);
  const clipPer5 = (clipCount * 5) / Math.max(span, 5);
  const keywordPer5 = (keywordCount * 5) / Math.max(span, 5);
  // Same rate from 40 distinct chatters ≫ same rate from 3 spammers; neutral
  // (×1) when the replay doesn't expose authors.
  const diversity = uniqueChatterFactor(page.map((m) => m.author));
  return {
    score: (per5 + hypePer5 * HYPE_WEIGHT + clipPer5 * CLIP_REQUEST_WEIGHT + keywordPer5 * KEYWORD_WEIGHT) * diversity,
    msgsPer5: Math.round(per5),
    hypeRatio: hypeCount / page.length,
    clipRatio: clipCount / page.length,
    clipRequested: clipCount > 0,
    keywordRatio: keywordCount / page.length,
    keywordHit: keywordCount > 0,
  };
}

/**
 * Network seams, injectable so the detection benchmark (scripts/bench-detection.ts)
 * can replay cached chat/audio instead of refetching on every tuning run.
 */
export type ScanDeps = {
  chatPages?: (videoId: string, offsets: number[]) => Promise<(ChatSample[] | null)[]>;
  audio?: (videoId: string, durationSec: number, opts: { startSec?: number }) => Promise<LoudnessScan | null>;
  viewerClips?: (videoId: string) => Promise<VodClip[]>;
};

// Twitch throttles chat-replay BURSTS: after ~90 pages in quick succession it
// starts answering with empty pages (getChatPages → null). Unpaced, a long VOD
// lost ~80% of its samples that way and the scanner went chat-blind past the
// first hour or two. A steady stream — one 10-page request at a time, at most
// one every 2s (~5 pages/s) — measured 0% throttled, so that's the pace; a
// throttled page still gets re-queued behind a growing cooldown, just in case.
// The coarse pass runs alongside the ~2-3 min audio scan, so it costs no
// extra wall time inside its budget.
const CHAT_BUDGET_MS = 130_000;
const DENSE_BUDGET_MS = 50_000;
// The dense pass only uses what's left before this point (from scan start),
// so the AI checks that follow (up to 16 transcriptions on a keyword hunt)
// still fit inside the 300s route limit after a slow audio scan.
const DENSE_DEADLINE_MS = 190_000;
const BATCH_INTERVAL_MS = 2_000;
// Areas shortlisted from the coarse grid for a dense read (≈180 extra pages).
const AREAS = 30;
const DENSE_STEPS = [-60, -40, -20, 20, 40, 60];
const COOLDOWN_MIN_MS = 2_000;
const COOLDOWN_MAX_MS = 20_000;

/**
 * Sample chat pages at many offsets, batched and paced; null = that sample
 * still failed when the time budget ran out.
 */
async function samplePages(
  videoId: string,
  offsets: number[],
  fetchPages = getChatPages,
  budgetMs = CHAT_BUDGET_MS,
): Promise<(ChatSample[] | null)[]> {
  const out: (ChatSample[] | null)[] = offsets.map(() => null);
  // Each batch takes offsets spread across the whole timeline (batch b gets
  // b, b+n, b+2n…), so if the budget runs out, coverage thins evenly instead
  // of leaving the end of the VOD unread.
  const nBatches = Math.ceil(offsets.length / BATCH);
  const queue: number[][] = Array.from({ length: nBatches }, (_, b) =>
    Array.from({ length: BATCH }, (_, k) => b + k * nBatches).filter((i) => i < offsets.length));
  const deadline = Date.now() + budgetMs;
  let cooldown = 0;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

  while (queue.length && Date.now() < deadline) {
    const idx = queue.shift()!;
    const started = Date.now();
    const pages = await fetchPages(videoId, idx.map((i) => offsets[i])).catch(() => idx.map(() => null));
    const failed = idx.filter((i, j) => { out[i] = pages[j] ?? null; return out[i] === null; });
    let next = started + BATCH_INTERVAL_MS;
    if (failed.length) {
      queue.push(failed);
      cooldown = Math.min(COOLDOWN_MAX_MS, cooldown ? cooldown * 2 : COOLDOWN_MIN_MS);
      next = Date.now() + cooldown;
    } else {
      cooldown = 0;
      // An answer this fast came from a cache (the benchmark's), not Twitch.
      if (Date.now() - started < 30) next = 0;
    }
    if (queue.length) await sleep(Math.min(next, deadline) - Date.now());
  }
  return out;
}

const asArea = (page: ChatSample[]) => ({ rate: pageRate(page), msgs: page });

/** Normalized [0,1] loudness series + its sample offsets, ready for peak-picking/lookup. */
function prepareAudio(scan: LoudnessScan): { offsets: number[]; smoothed: number[]; norm: number[] } {
  const { levels, windowSec } = scan;
  const start = scan.startSec ?? 0;
  const offsets = levels.map((_, w) => start + w * windowSec + windowSec / 2);
  const min = Math.min(...levels);
  const positive = levels.map((v) => v - min + 1);
  const smoothed = smooth(positive);
  return { offsets, smoothed, norm: normalize01(smoothed) };
}

/**
 * Scan a Twitch VOD's chat replay and audio track for the top `count`
 * clippable moments. Returns a discriminated result so callers can map
 * failures to HTTP codes (route) or just skip the run (engine).
 */
export async function scanTwitchVodHighlights(
  videoId: string,
  durationSec: number,
  count = 10,
  keywords: string[] = [],
  // Live mode: scan only [from, to] of a still-recording VOD (the part not
  // scanned by an earlier pass). Omitted = the whole VOD, as before.
  range?: { from: number; to: number },
  deps: ScanDeps = {},
): Promise<ScanResult> {
  const scanStart = Date.now();
  const fetchPages = deps.chatPages ?? getChatPages;
  const scanAudio = deps.audio ?? ((v: string, d: number, o: { startSec?: number }) => scanVodAudioEnergy("twitch", v, d, o));
  const vid = String(videoId ?? "").trim();
  const dur = Number(durationSec);
  const want = Math.max(1, Math.min(20, Number(count) || 10));

  if (!/^\d+$/.test(vid) || !Number.isFinite(dur)) {
    return { ok: false, status: 400, error: "videoId and durationSec are required" };
  }
  const from = range ? Math.max(0, range.from) : 0;
  const to = range ? Math.min(dur, range.to) : dur;
  if (range ? to - from < 120 : dur < 300) {
    return { ok: false, status: 400, error: range ? "Not enough new stream to scan yet." : "This VOD is too short to scan — open it in the editor directly." };
  }

  // ── Coarse pass: sample chat across the whole timeline, and scan the audio
  // track for loudness, concurrently — independent signals, independent work.
  // A live window samples denser (it's short), so spikes aren't missed. ──
  const span = to - from;
  // A short window (Live mode's 3–45 min) is sampled densely; a long range
  // (a marathon's recorded-so-far) like a whole VOD.
  const shortWindow = !!range && span <= 3600;
  // Keyword hunts sample denser: chat naming a moment ("BIG WIN") is short-lived.
  const step = shortWindow ? Math.max(20, Math.ceil(span / 60))
    : Math.max(keywords.length ? 30 : 60, Math.ceil(span / (keywords.length ? MAX_SAMPLES_KEYWORDS : MAX_SAMPLES)));
  const offsets: number[] = [];
  for (let t = Math.max(30, from); t < to - 10; t += step) offsets.push(t);

  const [samples, audioScan, vodClips] = await Promise.all([
    samplePages(vid, offsets, fetchPages),
    (range
      ? scanAudio(vid, span, { startSec: from })
      : scanAudio(vid, dur, {})).catch(() => null),
    // Best-effort: no clips (or a failed lookup) just means chat-only ranking.
    (deps.viewerClips ?? getVodClips)(vid).catch(() => [] as VodClip[]),
  ]);

  const audio = audioScan ? prepareAudio(audioScan) : null;
  // Mostly-missing chat (replay off, or Twitch kept throttling past the
  // budget) would rank whatever slice did load: rank by audio instead.
  const chatMissing = samples.filter((s) => s === null).length > offsets.length / 2;
  if (chatMissing && !audio) {
    return { ok: false, status: 502, error: "Chat replay isn't available for this VOD." };
  }

  const scored: PageScore[] = samples.map((s) => (s ? scorePage(s, keywords) : ZERO_SCORE));
  const chatDead = chatMissing || Math.max(...scored.map((x) => x.score)) === 0;

  if (chatDead) {
    if (!audio) {
      return { ok: false, status: 404, error: "No chat activity found in this VOD — can't detect highlights from chat." };
    }
    // Low/no-chat VOD — fall back to ranking by audio energy alone (Rumble-style)
    // instead of failing outright.
    const minGap = Math.max(180, audioScan!.windowSec * 10);
    const peakIdx = pickPeaks(audio.smoothed, audio.offsets, minGap, poolSize(want, keywords));
    const moments: HighlightMoment[] = peakIdx
      .map((w) => ({ t: Math.round(audio.offsets[w]), level: audio.norm[w] }))
      .sort((a, b) => b.level - a.level)
      .map((m, idx) => ({
        rank: idx + 1,
        t: m.t,
        score: Math.round(m.level * 100),
        msgsPer5: 0,
        sampleMessages: [],
        audioLevel: Math.round(m.level * 100),
        audioSpike: true,
      }));
    return finalizeShortlist(vid, moments, want, keywords, offsets.length, step, 0, streamBaseline(audioScan?.levels), scanStart + FINALIZE_START_BY_MS);
  }

  // The VOD's normal chat level — the floor a spike is measured against.
  // (Samples that never loaded aren't "quiet" — leave them out.)
  const loaded = samples.flatMap((s) => (s ? [s] : []));
  const baselineMsgsPer5 = median(scored.filter((_, i) => samples[i] !== null).map((x) => x.msgsPer5));
  const baseRate = median(loaded.map(pageRate));

  // ── Pass 1: shortlist areas from the coarse grid. Each sample is scored the
  // way a whole area is (rate × distinct chatters × shouting), smoothed so a
  // lone noisy page doesn't win. ──
  const coarse = smooth(samples.map((s, i) =>
    s ? areaScore([asArea(s)], baseRate) * (1 + scored[i].keywordRatio * 4) : 0));
  // Live windows are short — allow closer peaks (still never overlapping clips).
  const minGap = shortWindow ? 90 : Math.max(180, step * 2);
  let areaTimes = pickPeaks(coarse, offsets, AREA_RADIUS_SEC * 2, AREAS).map((i) => offsets[i]);
  if (keywords.length) {
    // Plus where chat names the user's keywords most, and the loudest moments
    // (a screamed keyword is a voice spike) — the transcript check sorts them out.
    areaTimes = unionTimes(areaTimes, keywordPeakTimes(scored, offsets, minGap, want * 2), AUDIO_MERGE_WINDOW_SEC);
    if (audio) {
      const audioMinGap = Math.max(180, audioScan!.windowSec * 10);
      const loud = pickPeaks(audio.smoothed, audio.offsets, audioMinGap, Math.max(want * 2, 16)).map((i) => Math.round(audio.offsets[i]));
      areaTimes = unionTimes(areaTimes, loud, AUDIO_MERGE_WINDOW_SEC);
    }
  }
  // (Without keywords, audio doesn't pick or boost moments on a VOD with live
  // chat: loudness didn't predict what viewers clip, and loud-but-unclipped
  // stretches crowded out real moments.)

  // ── Pass 2: read chat densely across each area (every 20s over ±60s). One
  // 4-second page is a noisy read; the whole stretch is what separates a
  // moment viewers clip from a merely busy minute. ──
  const pageAt = new Map<number, ChatSample[]>();
  offsets.forEach((o, i) => { if (samples[i]) pageAt.set(o, samples[i]!); });
  const denseOffsets = [...new Set(areaTimes.flatMap((t) => DENSE_STEPS.map((d) => Math.round(t + d))))]
    .filter((o) => o >= from && o < to - 10 && ![...pageAt.keys()].some((k) => Math.abs(k - o) < step / 4));
  const denseBudget = Math.min(DENSE_BUDGET_MS, scanStart + DENSE_DEADLINE_MS - Date.now());
  const densePages = denseOffsets.length && denseBudget > 0 ? await samplePages(vid, denseOffsets, fetchPages, denseBudget) : [];
  denseOffsets.forEach((o, j) => { if (densePages[j]) pageAt.set(o, densePages[j]!); });
  const allPages = [...pageAt.entries()].sort((a, b) => a[0] - b[0]);

  const areas = areaTimes.map((center) => {
    const inArea = allPages.filter(([o]) => Math.abs(o - center) <= AREA_RADIUS_SEC);
    const pages = inArea.map(([, p]) => p);
    // The moment is where chat peaks inside the area.
    const [t, page] = inArea.reduce<[number, ChatSample[]]>(
      (best, cur) => (pageRate(cur[1]) * (1 + shoutShare(cur[1])) > pageRate(best[1]) * (1 + shoutShare(best[1])) ? cur : best),
      [center, []],
    );
    const sc = scorePage(pages.flat(), keywords);
    const audioIdx = audio ? nearestIndex(audio.offsets, t) : -1;
    const audioLevel = audioIdx >= 0 ? Math.round(audio!.norm[audioIdx] * 100) : undefined;
    const value = areaScore(pages.map(asArea), baseRate) * (1 + sc.clipRatio * 3) * (1 + sc.keywordRatio * 4);
    return {
      t, page, value, audioLevel,
      msgsPer5: Math.round(pageRate(page) * 5),
      clipRequested: sc.clipRequested, keywordHit: sc.keywordHit,
      chatKeywords: keywords.length ? [...new Set(pages.flat().flatMap((x) => whichKeywords(x.text, keywords)))] : undefined,
      viewerClips: undefined as number | undefined, viewerClipViews: undefined as number | undefined,
    };
  }).filter((a) => a.page.length > 0);

  // ── Moments viewers already clipped: the most direct evidence there is, so
  // they rank above every chat-found moment (most viewed first); chat fills
  // the rest. ──
  const chatTop = Math.max(...areas.map((a) => a.value), 1e-9);
  const clipped = clippedMoments(vodClips).filter((c) => c.t >= from && c.t < to);
  const maxViews = Math.max(...clipped.map((c) => c.views), 1);
  const clipCandidates = clipped.map((c) => {
    const near = allPages.filter(([o]) => Math.abs(o - c.t) <= AREA_RADIUS_SEC);
    const [, page] = near.reduce<[number, ChatSample[]]>((best, cur) => (pageRate(cur[1]) > pageRate(best[1]) ? cur : best), [c.t, []]);
    const sc = scorePage(near.flatMap(([, p]) => p), keywords);
    const audioIdx = audio ? nearestIndex(audio.offsets, c.t) : -1;
    return {
      t: c.t, page, value: chatTop * (1 + c.views / maxViews),
      audioLevel: audioIdx >= 0 ? Math.round(audio!.norm[audioIdx] * 100) : undefined,
      msgsPer5: Math.round(pageRate(page) * 5),
      clipRequested: sc.clipRequested, keywordHit: sc.keywordHit,
      chatKeywords: keywords.length ? [...new Set(near.flatMap(([, p]) => p).flatMap((x) => whichKeywords(x.text, keywords)))] : undefined,
      viewerClips: c.clips, viewerClipViews: c.views,
    };
  });

  // A chat keyword mention is an explicit "this is what I want" — weigh it in.
  // With keywords, loud moments get a lift too (screams are voice spikes), and
  // a bigger pool goes on to the listen-for-keywords step.
  const spaced = pickTopSpaced(
    [...clipCandidates, ...areas],
    (a) => a.value * (a.keywordHit ? KEYWORD_HIT_BOOST : 1) * (keywords.length ? 1 + (a.audioLevel ?? 0) / 100 : 1),
    minGap, poolSize(want, keywords),
  );
  const top = Math.max(...spaced.map((a) => a.value), 1e-9);

  const moments: HighlightMoment[] = spaced
    .sort((a, b) => b.value - a.value)
    .map((m, idx) => ({
      rank: idx + 1,
      t: m.t,
      score: Math.round((m.value / top) * 100),
      msgsPer5: m.msgsPer5,
      // Keyword messages first, so the card shows why it matched.
      sampleMessages: [...new Set([...m.page].sort((a, b) => Number(whichKeywords(b.text, keywords).length > 0) - Number(whichKeywords(a.text, keywords).length > 0))
        .map((x) => cleanMessage(x.text)).filter(Boolean))].slice(0, 3),
      chatKeywords: m.chatKeywords,
      clipRequested: m.clipRequested,
      keywordHit: m.keywordHit,
      audioLevel: m.audioLevel,
      viewerClips: m.viewerClips,
      viewerClipViews: m.viewerClipViews,
    }));

  return finalizeShortlist(vid, moments, want, keywords, offsets.length, step, baselineMsgsPer5, streamBaseline(audioScan?.levels), scanStart + FINALIZE_START_BY_MS);
}

/**
 * Shared tail: transcript-confirm keyword mentions and classify genuine
 * audio reactions on the shortlist only (chat/audio text is cheap but noisy
 * — spam, sarcasm, game SFX; this catches moments chat never reacted to and
 * filters false positives), then apply the single final ordering pass.
 */
async function finalizeShortlist(
  vid: string,
  pool: HighlightMoment[],
  want: number,
  keywords: string[],
  scanned: number,
  stepSec: number,
  baselineMsgsPer5: number,
  streamBaselineDb: number | null,
  deadline?: number,
): Promise<ScanResult> {
  const moments = await finalizeHighlights("twitch", vid, pool, want, keywords, streamBaselineDb, deadline);
  return { ok: true, moments, scanned, stepSec, baselineMsgsPer5 };
}
