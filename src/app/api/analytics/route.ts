import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { analytics, posts, accounts, publicAccountColumns } from "@/lib/schema";
import { eq, and, desc } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { refreshPosts } from "@/lib/post-metrics";
import { parseDbTime } from "@/lib/auto-reply";

export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rows = await db
    .select({ analytics, post: posts, account: publicAccountColumns })
    .from(analytics)
    .innerJoin(posts, eq(analytics.postId, posts.id))
    .innerJoin(accounts, and(eq(posts.accountId, accounts.id), eq(accounts.userId, session.userId)))
    .orderBy(desc(analytics.fetchedAt));

  // Keep only the most recent analytics row per post
  const seen = new Set<number>();
  const deduped = rows.filter(({ post }) => {
    if (!post?.id || seen.has(post.id)) return false;
    seen.add(post.id);
    return true;
  });

  return NextResponse.json(deduped);
}

export const maxDuration = 60;
const TIME_LIMIT_MS = 45_000;
const SETTLED_DAYS = 30;

// ?maxAgeMinutes=N skips posts read within the last N minutes (12 hours once a
// post is over 30 days old and barely moves). Used by the automatic refresh on
// page entry to spare API quota. Without it every published post is re-read.
export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const started = Date.now();
  const maxAgeMinutes = Number(req.nextUrl.searchParams.get("maxAgeMinutes")) || 0;

  const published = await db
    .select({ post: { id: posts.id, platformPostId: posts.platformPostId, publishedAt: posts.publishedAt }, account: accounts, fetchedAt: analytics.fetchedAt })
    .from(posts)
    .innerJoin(accounts, and(eq(posts.accountId, accounts.id), eq(accounts.userId, session.userId)))
    .leftJoin(analytics, eq(analytics.postId, posts.id))
    .where(eq(posts.status, "published"));

  const due = new Map<number, (typeof published)[number]>();
  const fresh = new Set<number>();
  for (const row of published) {
    const { post, account, fetchedAt } = row;
    if (!post.platformPostId || !account.accessToken) continue; // disconnected: keep the last known numbers
    const settled = started - parseDbTime(post.publishedAt) > SETTLED_DAYS * 86_400_000;
    const maxAge = maxAgeMinutes > 0 ? (settled ? Math.max(maxAgeMinutes, 720) : maxAgeMinutes) * 60_000 : 0;
    if (maxAge && started - parseDbTime(fetchedAt) < maxAge) fresh.add(post.id);
    due.set(post.id, row);
  }
  for (const id of fresh) due.delete(id);
  // Newest first, so running out of time costs the least.
  const rows = [...due.values()].sort((a, b) => parseDbTime(b.post.publishedAt) - parseDbTime(a.post.publishedAt));
  const result = await refreshPosts(rows, started + TIME_LIMIT_MS);

  return NextResponse.json({
    ok: true, ...result,
    // Published, but the platform never told us which video it became (TikTok drafts).
    untracked: published.filter(({ post }) => !post.platformPostId).length,
  });
}
