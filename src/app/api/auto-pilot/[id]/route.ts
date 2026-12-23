import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { autoPilots } from "@/lib/schema";
import { eq, and } from "drizzle-orm";
import { getUserPlan, cappedClipsPerRun, checkAutoPilotCreate, autoPilotLimitMessage, autoPilotUpgradeMessage } from "@/lib/plan";
import { cleanPilotTemplate, resolvePilotTargets, ensureAutoPilotColumns, nextScanAt } from "@/lib/auto-pilot";
import { safeTimeZone } from "@/lib/timezone";

const CADENCES = ["daily", "weekly", "specific_days"];

async function ownPilot(userId: number, idParam: string) {
  const id = Number(idParam);
  if (!Number.isFinite(id)) return null;
  await ensureAutoPilotColumns();
  return (await db.select().from(autoPilots)
    .where(and(eq(autoPilots.id, id), eq(autoPilots.userId, userId))).limit(1))[0] ?? null;
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const pilot = await ownPilot(session.userId, id);
  if (!pilot) return NextResponse.json({ error: "Auto-Pilot not found" }, { status: 404 });

  const body = await req.json().catch(() => ({}));
  const patch: Partial<typeof autoPilots.$inferInsert> = {};

  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
  if (typeof body.autoPost === "boolean") patch.autoPost = body.autoPost;
  if (typeof body.liveMode === "boolean" && body.liveMode !== pilot.liveMode) {
    patch.liveMode = body.liveMode;
    // Switching modes: check the channel right away, starting fresh.
    patch.nextRunAt = new Date(Date.now() + 60_000).toISOString();
    patch.liveVodId = null; patch.liveOffset = 0; patch.liveClips = 0;
    patch.liveBaseline = null; patch.liveSamples = 0; patch.liveState = null;
    patch.liveScoreRef = null; patch.liveWindows = 0;
  }
  if (body.source === "vods" || body.source === "top_clips") {
    if (body.source !== (pilot.source ?? "vods")) {
      patch.source = body.source;
      patch.nextRunAt = new Date(Date.now() + 60_000).toISOString();
    }
    // Top clips is its own mode — never combined with Live mode.
    if (body.source === "top_clips" && pilot.liveMode) patch.liveMode = false;
  }
  if (body.clipWindow != null) patch.clipWindow = Number(body.clipWindow) === 7 ? 7 : 1;
  const newChannel = typeof body.channel === "string" && body.channel.trim() ? body.channel.trim() : null;
  const newPlatform = body.platform === "twitch" || body.platform === "kick" ? body.platform : null;
  if (newChannel) patch.channel = newChannel;
  if (newPlatform && newPlatform !== pilot.platform) patch.platform = newPlatform;
  // A different creator (or the same name on another site) is a fresh start:
  // forget the last stream so the next run clips their newest one.
  if ((newChannel && newChannel !== pilot.channel) || patch.platform) {
    patch.lastVodId = null; patch.lastVodAt = null; patch.lastRunAt = null;
    patch.lastError = null; patch.lastResult = null; patch.failCount = 0; patch.pendingClips = 0;
    patch.liveVodId = null; patch.liveOffset = 0; patch.liveClips = 0;
    patch.liveBaseline = null; patch.liveSamples = 0; patch.liveState = null;
    patch.liveScoreRef = null; patch.liveWindows = 0;
    patch.nextRunAt = new Date(Date.now() + 60_000).toISOString();
  }
  // Live mode follows Twitch's in-progress VOD — never on for Kick.
  if ((patch.platform ?? pilot.platform) === "kick" && (patch.liveMode ?? pilot.liveMode)) patch.liveMode = false;
  if (body.minConfidence != null) patch.minConfidence = Math.max(0, Math.min(100, Number(body.minConfidence) || 0));
  if (body.clipsPerRun != null) {
    const plan = await getUserPlan(session.userId);
    patch.clipsPerRun = cappedClipsPerRun(plan, Number(body.clipsPerRun) || 1);
  }
  if (Array.isArray(body.postTimes)) {
    const times = body.postTimes.filter((t: unknown) => typeof t === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(t));
    if (times.length) patch.postTimes = JSON.stringify(times);
  }
  if (typeof body.timezone === "string") patch.timezone = safeTimeZone(body.timezone);
  if (typeof body.cadence === "string" && CADENCES.includes(body.cadence)) patch.cadence = body.cadence;
  // Keep cadence and its day list consistent: daily carries no days; otherwise
  // store the provided list. (The client always sends `days`, so guard on the
  // effective cadence rather than blindly writing it.)
  const effCadence = patch.cadence ?? pilot.cadence;
  if (effCadence === "daily") {
    patch.days = null;
  } else if (Array.isArray(body.days)) {
    const days = body.days.filter((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6);
    // Live mode ignores the days, so an empty list is fine there.
    if (days.length === 0 && !(patch.liveMode ?? pilot.liveMode)) return NextResponse.json({ error: "Pick at least one day of the week." }, { status: 400 });
    patch.days = JSON.stringify(days);
  }
  // A new schedule moves the next check, instead of only taking effect after
  // one more run at the old time. A retry due sooner stays.
  const scheduleOf = (p: typeof patch | typeof pilot) => JSON.stringify([p.cadence, p.days, p.postTimes, p.timezone]);
  const merged = { ...pilot, ...patch };
  if (!patch.nextRunAt && !merged.liveMode && pilot.lastRunAt && scheduleOf(merged) !== scheduleOf(pilot)) {
    const parse = (raw: string | null) => { try { return raw ? JSON.parse(raw) : []; } catch { return []; } };
    const next = nextScanAt(new Date(), merged.cadence, parse(merged.days), parse(merged.postTimes), merged.timezone ?? "UTC");
    const retrying = (pilot.failCount ?? 0) > 0 || (pilot.pendingClips ?? 0) > 0;
    if (!retrying || !pilot.nextRunAt || next < pilot.nextRunAt) patch.nextRunAt = next;
  }
  if (body.targets !== undefined || body.targetAccountId != null) {
    const resolved = await resolvePilotTargets(session.userId, body.targets, body.targetAccountId);
    if ("error" in resolved) return NextResponse.json({ error: resolved.error }, { status: 400 });
    patch.targets = JSON.stringify(resolved.targets);
    patch.targetAccountId = resolved.targets[0].accountId;
  }
  if (body.template !== undefined) patch.template = await cleanPilotTemplate(session.userId, body.template);
  // Re-enabling a paused schedule should make it run soon rather than wait.
  if (patch.enabled === true && pilot.enabled === false) {
    // Paused pilots don't count towards the plan, so resuming has to be checked
    // like creating one.
    const cap = await checkAutoPilotCreate(session.userId);
    if (!cap.enabled) return NextResponse.json({ error: autoPilotUpgradeMessage() }, { status: 403 });
    if (!cap.allowed) return NextResponse.json({ error: autoPilotLimitMessage(cap) }, { status: 403 });
    patch.nextRunAt = new Date(Date.now() + 60_000).toISOString();
  }

  if (Object.keys(patch).length === 0) return NextResponse.json(pilot);

  const [updated] = await db.update(autoPilots).set(patch).where(eq(autoPilots.id, pilot.id)).returning();
  return NextResponse.json(updated);
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const pilot = await ownPilot(session.userId, id);
  if (!pilot) return NextResponse.json({ error: "Auto-Pilot not found" }, { status: 404 });

  await db.delete(autoPilots).where(eq(autoPilots.id, pilot.id));
  return NextResponse.json({ ok: true });
}
