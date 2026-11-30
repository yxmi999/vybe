// Per-user rate limit for AI-backed routes (titles, subtitles, edit assistant,
// covers, virality, B-roll, VOD highlight scans…). These share a pool of
// provider API keys, so without a per-user cap one user (or one script) could
// drain the pool for everyone. One shared budget across all AI features, with
// an hourly burst window and a daily cap, scaled by plan. Limits are
// env-overridable so they can be tuned without a deploy.
//
// The desktop app runs on the user's own keys, so it's never limited here.
// Like rateLimit(), this fails OPEN on DB errors.
import { NextResponse } from "next/server";
import { rateLimit } from "./rate-limit";
import { getUserPlan, type Plan } from "./plan";
import { isDesktop } from "./desktop";

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const AI_LIMITS: Record<Plan, { perHour: number; perDay: number }> = {
  free:    { perHour: envInt("AI_FREE_PER_HOUR", 30),     perDay: envInt("AI_FREE_PER_DAY", 100) },
  creator: { perHour: envInt("AI_CREATOR_PER_HOUR", 150), perDay: envInt("AI_CREATOR_PER_DAY", 800) },
  pro:     { perHour: envInt("AI_PRO_PER_HOUR", 400),     perDay: envInt("AI_PRO_PER_DAY", 2500) },
};

function wait(sec: number): string {
  if (sec < 90) return "a minute";
  const min = Math.ceil(sec / 60);
  if (min < 90) return `${min} minutes`;
  const h = Math.round(min / 60);
  return `${h} hour${h === 1 ? "" : "s"}`;
}

/**
 * Count one AI request for this user. Returns a 429 response to send back if
 * they're over their plan's limit, or null to carry on.
 */
export async function aiRateLimit(userId: number): Promise<NextResponse | null> {
  if (isDesktop()) return null;
  const plan = await getUserPlan(userId);
  const lim = AI_LIMITS[plan];

  // Hourly burst first; the daily counter only counts requests that got past it.
  let hit = await rateLimit(`ai:h:${userId}`, lim.perHour, 3600);
  let window: "hour" | "day" = "hour";
  if (hit.allowed) {
    hit = await rateLimit(`ai:d:${userId}`, lim.perDay, 86_400);
    window = "day";
  }
  if (hit.allowed) return null;

  const upsell = plan === "free" ? " Upgrade to Creator for much higher AI limits."
    : plan === "creator" ? " Pro has higher AI limits." : "";
  const message = window === "hour"
    ? `You're using AI tools very quickly. Please try again in ${wait(hit.retryAfterSec)}.${upsell}`
    : `You've reached today's AI limit for the ${plan[0].toUpperCase()}${plan.slice(1)} plan. It resets in ${wait(hit.retryAfterSec)}.${upsell}`;

  return NextResponse.json(
    { error: message, code: "ai_limit", plan, window, retryAfterSec: hit.retryAfterSec },
    { status: 429, headers: { "Retry-After": String(Math.max(1, hit.retryAfterSec)) } },
  );
}
