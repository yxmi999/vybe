import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { autoPilots, accounts } from "@/lib/schema";
import { parseTargets } from "@/lib/post-targets";
import { and, eq, desc } from "drizzle-orm";
import {
  getUserPlan, limitsFor, checkAutoPilotCreate, cappedClipsPerRun,
  autoClipsUsedThisMonth, autoPilotUpgradeMessage, autoPilotLimitMessage,
} from "@/lib/plan";
import { initialNextRun, cleanPilotTemplate, pilotStats, resolvePilotTargets, ensureAutoPilotColumns, isRunning } from "@/lib/auto-pilot";
import { safeTimeZone } from "@/lib/timezone";

const CADENCES = ["daily", "weekly", "specific_days"];
function validTimes(times: unknown): string[] | null {
  if (!Array.isArray(times) || times.length === 0) return null;
  const out: string[] = [];
  for (const t of times) {
    if (typeof t !== "string" || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) return null;
    out.push(t);
  }
  return out;
}

export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  await ensureAutoPilotColumns();
  const plan = await getUserPlan(session.userId);
  const lim = limitsFor(plan);
  const [pilots, used, stats, offline] = await Promise.all([
    db.select().from(autoPilots).where(eq(autoPilots.userId, session.userId)).orderBy(desc(autoPilots.createdAt)),
    autoClipsUsedThisMonth(session.userId),
    pilotStats(session.userId),
    // /api/accounts leaves these out, so the page couldn't say why a pilot skips one.
    db.select({ id: accounts.id, username: accounts.username }).from(accounts)
      .where(and(eq(accounts.userId, session.userId), eq(accounts.isActive, false))),
  ]);

  return NextResponse.json({
    plan,
    limits: {
      autoPilotEnabled: lim.autoPilotEnabled,
      maxAutoPilots: lim.maxAutoPilots,
      autoClipsPerMonth: lim.autoClipsPerMonth,
      maxClipsPerRun: lim.maxClipsPerRun,
    },
    used,
    pilots: pilots.map((p) => ({ ...p, running: isRunning(p),
      disconnected: offline.filter((a) => parseTargets(p.targets, p.targetAccountId).some((t) => t.accountId === a.id)).map((a) => a.username),
      stats: stats[p.id] ?? { review: 0, scheduled: 0, posted: 0, failed: 0 } })),
  });
}

export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  await ensureAutoPilotColumns();
  // Plan gate (fails closed) — block free, and enforce the schedule cap.
  const create = await checkAutoPilotCreate(session.userId);
  if (!create.enabled) return NextResponse.json({ error: autoPilotUpgradeMessage() }, { status: 403 });
  if (!create.allowed) return NextResponse.json({ error: autoPilotLimitMessage(create) }, { status: 403 });

  const body = await req.json().catch(() => ({}));
  const {
    platform = "twitch", channel, targetAccountId, targets,
    cadence, days, postTimes, clipsPerRun, minConfidence = 0,
    autoPost = false, template, liveMode = false, timezone, source, clipWindow,
  } = body;
  const topClips = source === "top_clips";

  if (platform !== "twitch" && platform !== "kick") return NextResponse.json({ error: "Pick Twitch or Kick." }, { status: 400 });
  const isKick = platform === "kick";
  if (!channel || !String(channel).trim()) return NextResponse.json({ error: `Enter a ${isKick ? "Kick" : "Twitch"} channel.` }, { status: 400 });
  if (!CADENCES.includes(cadence)) return NextResponse.json({ error: "Pick how often to run." }, { status: 400 });

  const times = validTimes(postTimes);
  if (!times) return NextResponse.json({ error: "Add at least one valid post time (HH:MM)." }, { status: 400 });

  let dayList: number[] = [];
  if (cadence !== "daily") {
    dayList = Array.isArray(days) ? days.filter((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6) : [];
    if (dayList.length === 0) return NextResponse.json({ error: "Pick at least one day of the week." }, { status: 400 });
  }

  // Every target must belong to the user and be able to receive a video.
  const resolved = await resolvePilotTargets(session.userId, targets, targetAccountId);
  if ("error" in resolved) return NextResponse.json({ error: resolved.error }, { status: 400 });

  const plan = await getUserPlan(session.userId);
  const cappedRun = cappedClipsPerRun(plan, Number(clipsPerRun) || 1);
  const conf = Math.max(0, Math.min(100, Number(minConfidence) || 0));

  const [created] = await db.insert(autoPilots).values({
    userId: session.userId,
    enabled: true,
    platform: isKick ? "kick" : "twitch",
    channel: String(channel).trim(),
    targetAccountId: resolved.targets[0].accountId,
    targets: JSON.stringify(resolved.targets),
    cadence,
    days: cadence === "daily" ? null : JSON.stringify(dayList),
    postTimes: JSON.stringify(times),
    timezone: safeTimeZone(timezone),
    clipsPerRun: cappedRun,
    minConfidence: conf,
    autoPost: !!autoPost,
    // Live mode follows Twitch's in-progress VOD — Twitch only.
    liveMode: liveMode === true && !topClips && !isKick,
    source: topClips ? "top_clips" : "vods",
    clipWindow: Number(clipWindow) === 7 ? 7 : 1,
    template: await cleanPilotTemplate(session.userId, template),
    nextRunAt: initialNextRun(cadence, dayList, times),
  }).returning();

  return NextResponse.json(created, { status: 201 });
}
