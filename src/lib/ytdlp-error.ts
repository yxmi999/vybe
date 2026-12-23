// Turn a failed yt-dlp run into the right explanation.
//
// YouTube often challenges cloud servers with "Sign in to confirm you're not a
// bot". That says nothing about the video, so it must never be reported as
// "private" just because the text contains "sign in". Server-only.
import { isDesktop } from "./desktop";

export type YtDlpFailure = "blocked" | "age" | "private" | "unavailable" | "other";

/** Everything yt-dlp printed, falling back to the thrown message. */
export function ytDlpErrorText(err: unknown): string {
  const e = err as { stderr?: string; message?: string } | null;
  return (e?.stderr || e?.message || String(err)).trim();
}

/** Order matters: bot and age checks also say "sign in". */
export function classifyYtDlpError(text: string): YtDlpFailure {
  if (/not a bot|HTTP Error 429|too many requests/i.test(text)) return "blocked";
  if (/confirm your age|age[- ]restricted/i.test(text)) return "age";
  if (/private|members[- ]only|login required|log ?in|sign in/i.test(text)) return "private";
  if (/unavailable|removed|does not exist/i.test(text)) return "unavailable";
  return "other";
}

/** User-facing text for a bot/rate-limit block or an age check, else null. */
export function ytDlpBlockMessage(kind: YtDlpFailure): string | null {
  if (kind === "blocked") {
    return isDesktop()
      ? "The video site is temporarily blocking downloads from your connection. The video itself may be fine — try again later, or upload the video file instead."
      : "The video site is blocking downloads from our servers right now. The video itself may be fine — use the Vybe desktop app, or upload the video file instead.";
  }
  if (kind === "age") return "This video is age-restricted, so it can't be downloaded from a link. Upload the video file instead.";
  return null;
}

/** Classify a failure and log the original error, which users never see. */
export function inspectYtDlpError(where: string, err: unknown): { kind: YtDlpFailure; blockMessage: string | null } {
  const text = ytDlpErrorText(err);
  const kind = classifyYtDlpError(text);
  console.error(`[yt-dlp] ${where} failed (${kind}): ${text.slice(0, 1500)}`);
  return { kind, blockMessage: ytDlpBlockMessage(kind) };
}
