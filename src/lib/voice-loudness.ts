// How loudly individual words were said — the difference between a streamer
// SCREAMING "oh yeah" at a big win and saying "oh yeah" in passing. Works on
// a short local clip plus Whisper's word timestamps.
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

const SR = 16000;          // decode rate (plenty for a loudness envelope)
const FRAME_SEC = 0.1;     // loudness frame — a shout's burst, not a whole sentence

// A word counts as screamed when it is at least this much louder (dB) than the
// streamer's normal speech in the same clip…
export const SHOUT_OVER_SPEECH_DB = 5;   // calibrated: a calm "oh my god" ≈ +0–2 dB, a screamed one ≈ +5–8 dB
// …or this much louder than the stream's typical loud moment (whole-VOD scan),
// which catches a scream that lasts the whole clip (no quiet speech to compare).
export const SHOUT_OVER_STREAM_DB = 6;

/** Mono 16 kHz PCM samples of a local media file's audio. */
export async function decodePcm(file: string): Promise<Int16Array> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const run = promisify(execFile);
  const { stdout } = await run(
    ffmpegInstaller.path,
    ["-hide_banner", "-nostats", "-i", file, "-vn", "-ac", "1", "-ar", String(SR), "-f", "s16le", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
  );
  const buf = stdout as unknown as Buffer;
  return new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
}

/** Loudest ~100ms RMS (dBFS) inside [startSec, endSec]; -Infinity when empty/silent. */
export function loudestDb(pcm: Int16Array, startSec: number, endSec: number): number {
  const frame = Math.round(SR * FRAME_SEC);
  const hop = Math.round(frame / 2);
  const a = Math.max(0, Math.floor(startSec * SR));
  const b = Math.min(pcm.length, Math.ceil(Math.max(endSec, startSec + FRAME_SEC) * SR));
  let best = 0;
  for (let i = a; i < b; i += hop) {
    const end = Math.min(b, i + frame);
    let sum = 0;
    for (let j = i; j < end; j++) sum += pcm[j] * pcm[j];
    const n = end - i;
    if (n > 0) best = Math.max(best, sum / n);
  }
  return best > 0 ? 10 * Math.log10(best / (32768 * 32768)) : -Infinity;
}

function median(xs: number[]): number {
  const s = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (!s.length) return -Infinity;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * For each keyword span (word index range), how many dB louder than normal it
 * was said — the larger of "vs the other speech in this clip" and "vs the
 * stream's typical loud moment" (when known) — and whether that's a scream.
 */
export function spanLoudness(
  pcm: Int16Array,
  words: { start: number; end: number }[],
  spans: { keyword: string; from: number; to: number }[],
  streamBaselineDb?: number | null,
): { keyword: string; db: number; overNormal: number; shouted: boolean }[] {
  const wordDb = words.map((w) => loudestDb(pcm, w.start, w.end));
  const speech = median(wordDb);
  return spans.map((s) => {
    const db = Math.max(...wordDb.slice(s.from, s.to + 1));
    const overSpeech = Number.isFinite(speech) ? db - speech : -Infinity;
    // A gap over 30 dB means the baseline itself is off (e.g. a mostly-silent
    // scan) — ignore it rather than calling everything a scream.
    const rawOverStream = streamBaselineDb != null && Number.isFinite(streamBaselineDb) ? db - streamBaselineDb : -Infinity;
    const overStream = rawOverStream > 30 ? -Infinity : rawOverStream;
    const shouted = overSpeech >= SHOUT_OVER_SPEECH_DB || overStream >= SHOUT_OVER_STREAM_DB;
    const overNormal = Math.max(overSpeech, overStream);
    return { keyword: s.keyword, db, overNormal: Number.isFinite(overNormal) ? Math.round(overNormal * 10) / 10 : 0, shouted };
  });
}
