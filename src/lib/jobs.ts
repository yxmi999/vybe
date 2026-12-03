import { eq, and } from "drizzle-orm";
import { db } from "./db";
import { jobs } from "./schema";

// Generic async job envelope: the mobile app POSTs to /api/jobs/{type} and
// polls GET /api/jobs/{id} instead of holding a foreground request open for
// the 120-300s some AI-assist routes can take. `type` -> handler is a plain
// in-process registry; each existing route's core logic gets wrapped once,
// not rewritten.
// `deadlineAt` (epoch ms) is when the platform will kill the function running
// the job; long handlers should finish, or stop cleanly, before it.
export type JobHandler = (input: unknown, ctx: { userId: number; deadlineAt: number }) => Promise<unknown>;

const registry = new Map<string, JobHandler>();

export function registerJob(type: string, handler: JobHandler) {
  registry.set(type, handler);
}

export function getJobHandler(type: string) {
  return registry.get(type);
}

export async function createJob(userId: number, type: string, input: unknown) {
  const [row] = await db
    .insert(jobs)
    .values({ userId, type, status: "queued", input: JSON.stringify(input ?? null) })
    .returning();
  return row;
}

// Runs the registered handler and persists the outcome. Called from
// next/server's `after()` so it executes post-response on Vercel (via
// waitUntil) while still returning the jobId to the client immediately.
export async function runJob(jobId: number, type: string, input: unknown, userId: number, deadlineAt: number) {
  const handler = getJobHandler(type);
  const now = () => new Date().toISOString();

  if (!handler) {
    await db.update(jobs).set({ status: "error", error: `Unknown job type: ${type}`, updatedAt: now() }).where(eq(jobs.id, jobId));
    return;
  }

  await db.update(jobs).set({ status: "running", updatedAt: now() }).where(eq(jobs.id, jobId));
  try {
    const result = await handler(input, { userId, deadlineAt });
    await db.update(jobs).set({ status: "done", result: JSON.stringify(result), updatedAt: now() }).where(eq(jobs.id, jobId));
  } catch (err) {
    console.error(`[jobs:${type}]`, err);
    await db.update(jobs).set({
      status: "error",
      error: err instanceof Error ? err.message : String(err),
      updatedAt: now(),
    }).where(eq(jobs.id, jobId));
  }
}

export async function getJobForUser(jobId: number, userId: number) {
  const [row] = await db.select().from(jobs).where(and(eq(jobs.id, jobId), eq(jobs.userId, userId))).limit(1);
  return row ?? null;
}

// SQLite's datetime('now') default is "YYYY-MM-DD HH:MM:SS" in UTC with no
// zone marker; runJob writes ISO strings. Read both as UTC.
function parseDbTime(s: string | null): number {
  if (!s) return NaN;
  return Date.parse(s.includes("T") ? s : `${s.replace(" ", "T")}Z`);
}

// A job still queued/running after its function could possibly have lived
// was killed by the platform without recording anything; mark it failed so
// pollers stop waiting forever.
export async function expireIfStale<T extends { id: number; status: string; updatedAt: string | null; createdAt: string | null }>(
  job: T, maxAgeMs: number,
): Promise<T> {
  if (job.status !== "queued" && job.status !== "running") return job;
  const last = parseDbTime(job.updatedAt ?? job.createdAt);
  if (!Number.isFinite(last) || Date.now() - last < maxAgeMs) return job;
  const error = "The server's time limit ran out before this job finished. Try again with a shorter clip or fewer heavy effects.";
  const updatedAt = new Date().toISOString();
  await db.update(jobs).set({ status: "error", error, updatedAt })
    .where(and(eq(jobs.id, job.id), eq(jobs.status, job.status)));
  return { ...job, status: "error", error, updatedAt };
}
