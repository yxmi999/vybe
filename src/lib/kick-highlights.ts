// Kick VOD highlight scanning — shared by the interactive route
// (/api/auto-clipper/kick-vod-highlights) and the Auto-Pilot engine, so both
// pick moments the same way. Mirrors twitch-highlights.ts.
import { kickGet } from "./kick";
import {
  isHype, isClipRequest, matchesKeywords, cleanMessage, smooth, pickPeaks, pMap, sharpnessFactor, median, fuse,
  uniqueChatterFactor, HYPE_WEIGHT, CLIP_REQUEST_WEIGHT, KEYWORD_WEIGHT,
  percentile, normalize01, nearestIndex, mergeCandidateTimes, pickTopSpaced,
  keywordPeakTimes, unionTimes, whichKeywords, KEYWORD_HIT_BOOST,
  AUDIO_SIGNAL_WEIGHT, AUDIO_MERGE_WINDOW_SEC,
} from "./chat-highlights";
import { finalizeHighlights, poolSize, streamBaseline, FINALIZE_START_BY_MS } from "./highlight-finalize";
import { scanVodAudioEnergy, type LoudnessScan } from "./audio-signal";
import type { HighlightMoment, ScanResult } from "./twitch-highlights";

// Kick's chat-replay endpoint returns the messages for a fixed ~5-second
// window starting at the requested timestamp. That means one request = one
// chat-rate sample, which is what makes scanning an 8-hour VOD cheap: we
// sample the timeline on a grid, score each window, and the spikes are the
// moments a human clipper would have clipped.
//
// Chat alone is a proxy though (it reacts on a delay, and a low-viewer VOD
// may not generate enough messages to spike at all), so a second, independent
// signal — the VOD's own audio loudness — is scanned across the whole
// timeline too and combined additively, exactly the way twitch-highlights.ts
// does it, so both platforms keep ranking moments the same way.
const WINDOW_SEC = 5;
const MAX_SAMPLES = 480;   // ≈ one per minute on an 8h VOD
const MAX_SAMPLES_KEYWORDS = 900; // denser when hunting keywords
const CONCURRENCY = 16;

type ChatMessage = { content?: string; type?: string; sender?: { username?: string } };
export type WindowMsg = { text: string; author?: string };

function isoAt(startMs: number, offsetSec: number): string {
  return new Date(startMs + offsetSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Messages in the ~5s chat window starting at startMs + offsetSec. */
async function chatWindow(channelId: number, startMs: number, offsetSec: number): Promise<WindowMsg[] | null> {
  const res = await kickGet(
    `v2/channels/${channelId}/messages?start_time=${encodeURIComponent(isoAt(startMs, offsetSec))}`,
  );
  if (!res.ok) return null;
  const body = res.data as { data?: { messages?: ChatMessage[] } };
  return (body.data?.messages ?? [])
    .filter((m) => m.type === "message" && typeof m.content === "string")
    .map((m) => ({ text: m.content as string, author: m.sender?.username || undefined }));
}

type WindowScore = {
  score: number; msgsPer5: number; hypeRatio: number; clipRatio: number; clipRequested: boolean;
  keywordRatio: number; keywordHit: boolean;
};

const ZERO_SCORE: WindowScore = { score: 0, msgsPer5: 0, hypeRatio: 0, clipRatio: 0, clipRequested: false, keywordRatio: 0, keywordHit: false };

// Window score = message count + hype (×2) + explicit clip requests (×5) +
// requested-keyword mentions (×6), damped by chatter diversity (the same rate
// from three spammers means far less than from forty people). A "!clip" /
// "clip that" is chat literally voting to clip this moment. Windows are a
// fixed ~5s, so the raw count IS the msgs/5s rate. Also returns each channel's
// share for fusion — the same shape the Twitch scanner uses, so both
// platforms rank moments identically.
function scoreWindow(msgs: WindowMsg[], keywords: string[] = []): WindowScore {
  const hype = msgs.filter((m) => isHype(m.text)).length;
  const clip = msgs.filter((m) => isClipRequest(m.text)).length;
  const keyword = msgs.filter((m) => matchesKeywords(m.text, keywords)).length;
  const diversity = uniqueChatterFactor(msgs.map((m) => m.author));
  return {
    score: (msgs.length + hype * HYPE_WEIGHT + clip * CLIP_REQUEST_WEIGHT + keyword * KEYWORD_WEIGHT) * diversity,
    msgsPer5: msgs.length,
    hypeRatio: msgs.length ? hype / msgs.length : 0,
    clipRatio: msgs.length ? clip / msgs.length : 0,
    clipRequested: clip > 0,
    keywordRatio: msgs.length ? keyword / msgs.length : 0,
    keywordHit: keyword > 0,
  };
}

/**
 * Network seams, injectable so the detection benchmark (scripts/bench-detection.ts)
 * can replay cached chat/audio instead of refetching on every tuning run.
 */
export type KickScanDeps = {
  chatWindow?: (offsetSec: number) => Promise<WindowMsg[] | null>;
  audio?: (vodRef: string, durationSec: number) => Promise<LoudnessScan | null>;
};

/** Normalized [0,1] loudness series + its sample offsets, ready for peak-picking/lookup. */
function prepareAudio(scan: LoudnessScan): { offsets: number[]; smoothed: number[]; norm: number[] } {
  const { levels, windowSec } = scan;
  const offsets = levels.map((_, w) => w * windowSec + windowSec / 2);
  const min = Math.min(...levels);
  const positive = levels.map((v) => v - min + 1);
  const smoothed = smooth(positive);
  return { offsets, smoothed, norm: normalize01(smoothed) };
}



/**
 * Scan a Kick VOD's chat replay (and its audio, when the VOD uuid is given)
 * for the top `count` clippable moments.
 */
export async function scanKickVodHighlights(opts: {
  channelId: number;
  startTime: string;      // VOD start, ISO
  durationSec: number;
  count?: number;
  keywords?: string[];
  vodRef?: string;        // VOD uuid — enables the audio + verification passes
}, deps: KickScanDeps = {}): Promise<ScanResult> {
  const chId = Number(opts.channelId);
  const startMs = Date.parse(String(opts.startTime ?? ""));
  const dur = Number(opts.durationSec);
  const want = Math.max(1, Math.min(20, Number(opts.count) || 10));
  const kw = opts.keywords ?? [];
  const ref = opts.vodRef || undefined;
  const scanStart = Date.now();
  const getWindow = (t: number) => (deps.chatWindow ? deps.chatWindow(t) : chatWindow(chId, startMs, t));
  const scanAudio = deps.audio ?? ((r: string, d: number) => scanVodAudioEnergy("kick", r, d));

  if (!chId || Number.isNaN(startMs) || !Number.isFinite(dur)) {
    return { ok: false, status: 400, error: "channelId, startTime, and durationSec are required" };
  }
  if (dur < 300) {
    return { ok: false, status: 400, error: "This VOD is too short to scan — open it in the editor directly." };
  }

  // ── Coarse pass: sample chat across the whole timeline, and scan the
  // audio track for loudness (if we have a VOD ref to fetch it), concurrently. ──
  // Keyword hunts sample denser: chat naming a moment ("BIG WIN") is short-lived.
  const step = Math.max(kw.length ? 30 : 60, Math.ceil(dur / (kw.length ? MAX_SAMPLES_KEYWORDS : MAX_SAMPLES)));
  const offsets: number[] = [];
  for (let t = 30; t < dur - WINDOW_SEC; t += step) offsets.push(t);

  const [samples, audioScan] = await Promise.all([
    (async () => {
      const s = await pMap(offsets, getWindow, CONCURRENCY);
      // A failed window scores zero and can hide a real spike — retry them
      // once at lower concurrency before giving up on those slots.
      const failedIdx = s.flatMap((x, i) => (x === null ? [i] : []));
      if (failedIdx.length > 0 && failedIdx.length <= offsets.length / 2) {
        const retried = await pMap(failedIdx, (i) => getWindow(offsets[i]), 4);
        failedIdx.forEach((i, j) => { s[i] = retried[j]; });
      }
      return s;
    })(),
    ref ? scanAudio(ref, dur).catch(() => null) : Promise.resolve(null),
  ]);

  const failed = samples.filter((s) => s === null).length;
  if (failed > offsets.length / 2) {
    return { ok: false, status: 502, error: "Kick's chat replay kept failing (Cloudflare). Try again in a moment." };
  }

  const scored = samples.map((s) => (s ? scoreWindow(s, kw) : ZERO_SCORE));
  const chatDead = Math.max(...scored.map((x) => x.score)) === 0;
  const audio = audioScan ? prepareAudio(audioScan) : null;

  if (chatDead) {
    if (!audio) {
      return { ok: false, status: 404, error: "No chat activity found in this VOD — can't detect highlights from chat." };
    }
    // Low/no-chat VOD — fall back to ranking by audio energy alone instead
    // of failing outright.
    const minGap = Math.max(180, audioScan!.windowSec * 10);
    const peakIdx = pickPeaks(audio.smoothed, audio.offsets, minGap, poolSize(want, kw));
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
    const ranked = await finalizeHighlights("kick", ref, moments, want, kw, streamBaseline(audioScan?.levels), scanStart + FINALIZE_START_BY_MS);
    return { ok: true, moments: ranked, scanned: offsets.length, stepSec: step, baselineMsgsPer5: 0 };
  }

  // The VOD's normal chat level — the floor a spike is measured against.
  const baselineMsgsPer5 = median(scored.map((x) => x.msgsPer5));
  // This VOD's own "typical strong chat moment" scale — used to weigh the
  // audio contribution proportionally instead of a fixed magic number.
  const chatReferenceScale = percentile(scored.map((x) => x.score).filter((s) => s > 0), 90);

  // ── Pick local maxima from chat, independently from audio, and merge ──
  const smoothed = smooth(scored.map((x) => x.score));
  const minGap = Math.max(180, step * 2);
  const chatPeakIdx = pickPeaks(smoothed, offsets, minGap, want * 2);
  // Plus the windows where chat names the user's keywords most — considered
  // even when chat isn't unusually fast there.
  const chatTimes = unionTimes(
    chatPeakIdx.map((i) => offsets[i]),
    kw.length ? keywordPeakTimes(scored, offsets, minGap, want * 2) : [],
    AUDIO_MERGE_WINDOW_SEC,
  );

  let audioTimes: number[] = [];
  if (audio) {
    const audioMinGap = Math.max(180, audioScan!.windowSec * 10);
    // Keyword hunts look at more loud moments: a screamed keyword is a voice spike.
    audioTimes = pickPeaks(audio.smoothed, audio.offsets, audioMinGap, kw.length ? Math.max(want * 2, 16) : want * 2).map((i) => audio.offsets[i]);
  }
  const merged = mergeCandidateTimes(chatTimes, audioTimes, AUDIO_MERGE_WINDOW_SEC);

  // ── Refine: probe halfway between grid points around each chat-driven
  // candidate; audio-only candidates get one direct chat probe at their
  // exact time so they still carry real msgsPer5/hype/clip fields. ──
  const refined = await pMap(
    merged,
    async (c) => {
      let t: number, msgs: WindowMsg[], sc: WindowScore;
      if (c.fromChat) {
        const gridIdx = nearestIndex(offsets, c.t);
        let best = { t: offsets[gridIdx], msgs: samples[gridIdx] ?? [], ...scored[gridIdx] };
        const probes = [best.t - Math.round(step / 2), best.t + Math.round(step / 2)].filter(
          (p) => p >= 0 && p < dur - WINDOW_SEC,
        );
        for (const p of probes) {
          const pmsgs = await getWindow(p);
          if (pmsgs) {
            const s = scoreWindow(pmsgs, kw);
            if (s.score > best.score) best = { t: p, msgs: pmsgs, ...s };
          }
        }
        t = best.t; msgs = best.msgs; sc = best;
      } else {
        t = Math.round(c.t);
        msgs = (await getWindow(t)) ?? [];
        sc = scoreWindow(msgs, kw);
      }

      const chatIdx = nearestIndex(offsets, t);
      const audioIdx = audio ? nearestIndex(audio.offsets, t) : -1;
      const audioTerm = audio && audioIdx >= 0 ? AUDIO_SIGNAL_WEIGHT * audio.norm[audioIdx] * chatReferenceScale : 0;
      const sharpness = audio && audioIdx >= 0
        ? Math.max(sharpnessFactor(smoothed, chatIdx), sharpnessFactor(audio.smoothed, audioIdx))
        : sharpnessFactor(smoothed, chatIdx);
      // Fuse rate with quality signals — sharpness of the spike, hype
      // density, explicit clip requests, and requested-keyword mentions —
      // exactly like the Twitch scanner. fuse() itself is unchanged; only
      // its first argument now folds in the audio contribution.
      const base = sc.score + audioTerm;
      const fused = fuse(base, sharpness, sc.hypeRatio, sc.clipRatio, sc.keywordRatio);
      return {
        t, msgs, ...sc, fused,
        audioLevel: audioIdx >= 0 ? Math.round(audio!.norm[audioIdx] * 100) : undefined,
        audioSpike: c.fromAudio && !c.fromChat,
      };
    },
    CONCURRENCY,
  );

  // Re-space across the merged union — chat-only and audio-only peaks were
  // each spaced within their own channel but not against each other.
  // A chat keyword mention is an explicit "this is what I want" — weigh it in.
  // With keywords, loud moments get a lift too (screams are voice spikes), and
  // a bigger pool goes on to the listen-for-keywords step.
  const spaced = pickTopSpaced(
    refined,
    (c) => c.fused * (c.keywordHit ? KEYWORD_HIT_BOOST : 1) * (kw.length ? 1 + (c.audioLevel ?? 0) / 100 : 1),
    minGap, poolSize(want, kw),
  );

  const moments: HighlightMoment[] = spaced
    .sort((a, b) => b.fused - a.fused)
    .map((m, idx) => ({
      rank: idx + 1,
      t: m.t,
      score: Math.round(m.fused),
      msgsPer5: m.msgsPer5,
      // Keyword messages first, so the card shows why it matched.
      sampleMessages: [...new Set([...m.msgs].sort((a, b) => Number(whichKeywords(b.text, kw).length > 0) - Number(whichKeywords(a.text, kw).length > 0))
        .map((x) => cleanMessage(x.text)).filter(Boolean))].slice(0, 3),
      chatKeywords: kw.length ? [...new Set(m.msgs.flatMap((x) => whichKeywords(x.text, kw)))] : undefined,
      clipRequested: m.clipRequested,
      keywordHit: m.keywordHit,
      audioLevel: m.audioLevel,
      audioSpike: m.audioSpike,
    }));

  // Transcript-confirm keyword mentions and classify genuine audio
  // reactions on the shortlist, using the VOD uuid if the client sent one
  // (Kick's chat-window scan doesn't need it, but cutting a section for
  // either verification pass does).
  const ranked = await finalizeHighlights("kick", ref, moments, want, kw, streamBaseline(audioScan?.levels), scanStart + FINALIZE_START_BY_MS);

  return { ok: true, moments: ranked, scanned: offsets.length, stepSec: step, baselineMsgsPer5 };
}
