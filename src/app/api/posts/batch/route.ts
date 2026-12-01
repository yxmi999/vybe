import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { posts, accounts } from "@/lib/schema";
import { and, eq, inArray } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { publishPostNow } from "@/lib/scheduler";

// Mass posting: one video/caption to several accounts in a single request,
// each at its own time (or right now). All rows share a group id so the app
// can show them as one post going out everywhere.
export const maxDuration = 300;

const CAPTION_LIMITS: Record<string, number> = { twitter: 280, tiktok: 2200, instagram: 2200, youtube: 5000 };
const MAX_ITEMS = 20;

type Item = {
  accountId: number;
  content?: string;
  metadata?: Record<string, unknown> | null;
  scheduledAt?: string;
  publishNow?: boolean;
};

export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const items: Item[] = Array.isArray(body.items) ? body.items : [];
  const mediaUrls: string[] = Array.isArray(body.mediaUrls) ? body.mediaUrls.filter((u: unknown) => typeof u === "string") : [];
  const draft = body.status === "draft";
  if (items.length === 0) return NextResponse.json({ error: "Pick at least one account." }, { status: 400 });
  if (items.length > MAX_ITEMS) return NextResponse.json({ error: `Up to ${MAX_ITEMS} accounts at once.` }, { status: 400 });

  const ids = [...new Set(items.map((i) => Number(i.accountId)))];
  const owned = await db.select().from(accounts)
    .where(and(eq(accounts.userId, session.userId), inArray(accounts.id, ids)));
  const byId = new Map(owned.map((a) => [a.id, a]));

  // Validate everything before writing anything, so a bad row can't leave a
  // half-created group behind.
  const rows: (typeof posts.$inferInsert)[] = [];
  const now = Date.now();
  for (const it of items) {
    const acct = byId.get(Number(it.accountId));
    if (!acct) return NextResponse.json({ error: "One of the accounts wasn't found. Reload and try again." }, { status: 404 });
    const content = typeof it.content === "string" ? it.content : "";
    const limit = CAPTION_LIMITS[acct.platform] ?? 5000;
    if (content.length > limit) {
      return NextResponse.json({ error: `Caption for @${acct.username} is over ${acct.platform === "twitter" ? "X" : acct.platform}'s ${limit} character limit.` }, { status: 400 });
    }
    const when = it.publishNow ? new Date(now) : new Date(it.scheduledAt ?? "");
    if (Number.isNaN(when.getTime())) return NextResponse.json({ error: `Pick a valid time for @${acct.username}.` }, { status: 400 });
    rows.push({
      accountId: acct.id,
      platform: acct.platform,
      content,
      mediaUrls: mediaUrls.length ? JSON.stringify(mediaUrls) : null,
      metadata: it.metadata ? JSON.stringify(it.metadata) : null,
      scheduledAt: when.toISOString(),
      status: draft && !it.publishNow ? "draft" : "scheduled",
    });
  }

  const groupId = rows.length > 1 ? randomUUID() : null;
  const inserted = await db.insert(posts).values(rows.map((r) => ({ ...r, groupId }))).returning();

  // "Now" items publish in parallel inside this request; the rest wait for the scheduler.
  const results = await Promise.all(inserted.map(async (row, i) => {
    const after = items[i].publishNow ? (await publishPostNow(row.id)) ?? row : row;
    return {
      postId: after.id,
      accountId: after.accountId,
      platform: after.platform,
      status: after.status,
      scheduledAt: after.scheduledAt,
      errorMessage: after.errorMessage,
    };
  }));

  return NextResponse.json({ groupId, results });
}
