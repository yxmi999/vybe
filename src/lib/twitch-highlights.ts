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
import { getChatPages, type ChatSample } from "./twitch-gql";
import {
  isHype, isClipRequest, matchesKeywords, cleanMessage, smooth, pickPeaks, pMap, sharpnessFactor, median, fuse,
  uniqueChatterFactor, HYPE_WEIGHT, CLIP_REQUEST_WEIGHT, KEYWORD_WEIGHT,
  percentile, normalize01, nearestIndex, mergeCandidateTimes, pickTopSpaced,
  keywordPeakTimes, unionTimes, whichKeywords, KEYWORD_HIT_BOOST,
  AUDIO_SIGNAL_WEIGHT, AUDIO_MERGE_WINDOW_SEC,
} from "./chat-highlights";
import { finalizeHighlights, poolSize, streamBaseline } from "./highlight-finalize";
import { scanVodAudioEnergy, type LoudnessScan } from "./audio-signal";

const MAX_SAMPLES = 480;   // ≈ one per minute on an 8h VOD
const MAX_SAMPLES_KEYWORDS = 720; // denser when hunting keywords
const BATCH = 10;          // GQL operations per HTTP request
const CONCURRENCY = 5;     // batches in flight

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
};

// Twitch throttles chat-replay bursts: after ~90 pages in quick succession it
// starts answering with empty pages (getChatPages → null). Unpaced, a long VOD
// lost ~80% of its samples that way and the scanner went chat-blind past the
// first hour or two. So: every throttled page is re-queued, and all workers
// share one cooldown that grows while Twitch keeps throttling and shrinks
// once it stops. The coarse pass runs alongside the ~2-3 min audio scan, so
// pacing it inside this budget doesn't make a scan slower.
const CHAT_BUDGET_MS = 150_000;
const PROBE_BUDGET_MS = 30_000;
const COOLDOWN_MIN_MS = 1_000;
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
  const queue: number[][] = [];
  for (let i = 0; i < offsets.length; i += BATCH) queue.push(offsets.slice(i, i + BATCH).map((_, j) => i + j));
  const deadline = Date.now() + budgetMs;
  let coolUntil = 0;
  let cooldown = 0;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length && Date.now() < deadline) {
      const wait = coolUntil - Date.now();
      if (wait > 0) { await sleep(Math.min(wait, deadline - Date.now())); continue; }
      const idx = queue.shift()!;
      const pages = await fetchPages(videoId, idx.map((i) => offsets[i])).catch(() => idx.map(() => null));
      const failed = idx.filter((i, j) => { out[i] = pages[j] ?? null; return out[i] === null; });
      if (failed.length) {
        queue.push(failed);
        cooldown = Math.min(COOLDOWN_MAX_MS, cooldown ? cooldown * 2 : COOLDOWN_MIN_MS);
        coolUntil = Date.now() + cooldown;
      } else if (cooldown) {
        cooldown = cooldown > COOLDOWN_MIN_MS ? cooldown / 2 : 0;
      }
    }
  }));
  return out;
}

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

  const [samples, audioScan] = await Promise.all([
    samplePages(vid, offsets, fetchPages),
    (range
      ? scanAudio(vid, span, { startSec: from })
      : scanAudio(vid, dur, {})).catch(() => null),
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
    return finalizeShortlist(vid, moments, want, keywords, offsets.length, step, 0, streamBaseline(audioScan?.levels));
  }

  // The VOD's normal chat level — the floor a spike is measured against.
  // (Samples that never loaded aren't "quiet" — leave them out.)
  const baselineMsgsPer5 = median(scored.filter((_, i) => samples[i] !== null).map((x) => x.msgsPer5));
  // This VOD's own "typical strong chat moment" scale — used to weigh the
  // audio contribution proportionally instead of a fixed magic number.
  const chatReferenceScale = percentile(scored.map((x) => x.score).filter((s) => s > 0), 90);

  // ── Pick local maxima from chat, independently from audio, and merge ──
  const smoothed = smooth(scored.map((x) => x.score));
  // Live windows are short — allow closer peaks (still never overlapping clips).
  const minGap = shortWindow ? 90 : Math.max(180, step * 2);
  const chatPeakIdx = pickPeaks(smoothed, offsets, minGap, want * 2);
  // Plus the windows where chat names the user's keywords most — considered
  // even when chat isn't unusually fast there.
  const chatTimes = unionTimes(
    chatPeakIdx.map((i) => offsets[i]),
    keywords.length ? keywordPeakTimes(scored, offsets, minGap, want * 2) : [],
    AUDIO_MERGE_WINDOW_SEC,
  );

  let audioTimes: number[] = [];
  if (audio) {
    const audioMinGap = Math.max(180, audioScan!.windowSec * 10);
    // Keyword hunts look at more loud moments: a screamed keyword is a voice spike.
    audioTimes = pickPeaks(audio.smoothed, audio.offsets, audioMinGap, keywords.length ? Math.max(want * 2, 16) : want * 2).map((i) => audio.offsets[i]);
  }
  const merged = mergeCandidateTimes(chatTimes, audioTimes, AUDIO_MERGE_WINDOW_SEC);

  // ── Refine: probe halfway between grid points around each chat-driven
  // candidate; audio-only candidates get one direct chat probe at their exact
  // time so they still carry real msgsPer5/hype/clip fields. ──
  const probeOffsets = [...new Set(merged.flatMap((c) => c.fromChat
    ? [c.t - Math.round(step / 2), c.t + Math.round(step / 2)].filter((p) => p >= from && p < to - 10)
    : [Math.round(c.t)]))];
  const probePages = probeOffsets.length ? await samplePages(vid, probeOffsets, fetchPages, PROBE_BUDGET_MS) : [];
  const probeMap = new Map(probeOffsets.map((t, j) => [t, probePages[j]]));

  const refined = await pMap(merged, async (c) => {
    let t: number, page: ChatSample[], sc: PageScore;
    if (c.fromChat) {
      const gridIdx = nearestIndex(offsets, c.t);
      let best = { t: offsets[gridIdx], page: samples[gridIdx] ?? [], ...scored[gridIdx] };
      for (const p of [best.t - Math.round(step / 2), best.t + Math.round(step / 2)]) {
        const pg = probeMap.get(p);
        if (pg) {
          const s = scorePage(pg, keywords);
          if (s.score > best.score) best = { t: p, page: pg, ...s };
        }
      }
      t = best.t; page = best.page; sc = best;
    } else {
      t = Math.round(c.t);
      page = probeMap.get(t) ?? [];
      sc = scorePage(page, keywords);
    }

    const chatIdx = nearestIndex(offsets, t);
    const audioIdx = audio ? nearestIndex(audio.offsets, t) : -1;
    const audioTerm = audio && audioIdx >= 0 ? AUDIO_SIGNAL_WEIGHT * audio.norm[audioIdx] * chatReferenceScale : 0;
    const sharpness = audio && audioIdx >= 0
      ? Math.max(sharpnessFactor(smoothed, chatIdx), sharpnessFactor(audio.smoothed, audioIdx))
      : sharpnessFactor(smoothed, chatIdx);
    // Fuse the combined base signal with quality signals: how sharply this
    // point spikes above its neighbours, how much of the chat is actual hype
    // (not just fast), whether chat explicitly asked to clip it, and whether
    // chat mentioned a requested keyword. fuse() itself is unchanged — only
    // its first argument now folds in the audio contribution, so when audio
    // is unavailable (audioTerm === 0 for every candidate) the result is
    // identical to chat-only scoring.
    const base = sc.score + audioTerm;
    const fused = fuse(base, sharpness, sc.hypeRatio, sc.clipRatio, sc.keywordRatio);
    return {
      t, page, ...sc, fused,
      audioLevel: audioIdx >= 0 ? Math.round(audio!.norm[audioIdx] * 100) : undefined,
      audioSpike: c.fromAudio && !c.fromChat,
    };
  }, CONCURRENCY);

  // Re-space across the merged union — chat-only and audio-only peaks were
  // each spaced within their own channel but not against each other.
  // A chat keyword mention is an explicit "this is what I want" — weigh it in.
  // With keywords, loud moments get a lift too (screams are voice spikes), and
  // a bigger pool goes on to the listen-for-keywords step.
  const spaced = pickTopSpaced(
    refined,
    (c) => c.fused * (c.keywordHit ? KEYWORD_HIT_BOOST : 1) * (keywords.length ? 1 + (c.audioLevel ?? 0) / 100 : 1),
    minGap, poolSize(want, keywords),
  );

  const moments: HighlightMoment[] = spaced
    .sort((a, b) => b.fused - a.fused)
    .map((m, idx) => ({
      rank: idx + 1,
      t: m.t,
      score: Math.round(m.fused),
      msgsPer5: m.msgsPer5,
      // Keyword messages first, so the card shows why it matched.
      sampleMessages: [...new Set([...m.page].sort((a, b) => Number(whichKeywords(b.text, keywords).length > 0) - Number(whichKeywords(a.text, keywords).length > 0))
        .map((x) => cleanMessage(x.text)).filter(Boolean))].slice(0, 3),
      chatKeywords: keywords.length ? [...new Set(m.page.flatMap((x) => whichKeywords(x.text, keywords)))] : undefined,
      clipRequested: m.clipRequested,
      keywordHit: m.keywordHit,
      audioLevel: m.audioLevel,
      audioSpike: m.audioSpike,
    }));

  return finalizeShortlist(vid, moments, want, keywords, offsets.length, step, baselineMsgsPer5, streamBaseline(audioScan?.levels));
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
): Promise<ScanResult> {
  const moments = await finalizeHighlights("twitch", vid, pool, want, keywords, streamBaselineDb);
  return { ok: true, moments, scanned, stepSec, baselineMsgsPer5 };
}
