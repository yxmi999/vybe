import { NextRequest, NextResponse } from "next/server";
import { runDueAutoPilots } from "@/lib/auto-pilot";
import { refreshAutoPilotOutcomes } from "@/lib/outcomes";
import { refreshLeaderboardMetrics } from "@/lib/leaderboard";
import { isCronAuthorized } from "@/lib/cron-auth";

// Runs every due Auto-Pilot schedule. Driven by GitHub Actions (.github/workflows/cron.yml).
// When CRON_SECRET is set, Vercel sends it as a Bearer token — we require it so
// the endpoint isn't public. Same pattern as /api/clips/cleanup.
export const maxDuration = 300;

const authorized = (req: NextRequest) => isCronAuthorized(req);

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // Stay well inside maxDuration (300s): if Vercel kills the function, the
  // caller gets a 504 and the pilot being worked on never saves nextRunAt, so
  // it stays due and times out again on every run. Stop starting work early
  // instead; whatever is left over runs next time.
  const started = Date.now();
  try {
    const results = await runDueAutoPilots(3, { startBy: started + 120_000, clipBy: started + 180_000 });
    // Piggyback: pull fresh view counts for recent Auto-Pilot posts so the
    // signal-vs-outcome calibration data accumulates without its own cron.
    // Skipped when the run used most of the budget; they catch up next time.
    const late = () => Date.now() - started > 200_000;
    const outcomes = late() ? "deferred" : await refreshAutoPilotOutcomes();
    // Same idea for the views leaderboard (watermarked videos).
    const leaderboard = late() ? "deferred" : await refreshLeaderboardMetrics();
    return NextResponse.json({ ok: true, ran: results.length, results, outcomes, leaderboard });
  } catch (err) {
    console.error("[auto-pilot/run]", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Auto-Pilot run failed" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return GET(req);
}
