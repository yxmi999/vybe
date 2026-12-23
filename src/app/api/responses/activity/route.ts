import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { autoResponseLog, accounts, posts } from "@/lib/schema";
import { eq, and, count, desc, gte, ne } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { postLabel } from "@/lib/post-title";

// Recent auto-replies (sent + failed) for the Auto-Respond activity feed, and
// how many each account sent in the last 24 hours.
export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const day = new Date(Date.now() - 86_400_000).toISOString().replace("T", " ").slice(0, 19);
  const [rows, today] = await Promise.all([db
    .select({
      id: autoResponseLog.id,
      ruleId: autoResponseLog.ruleId,
      commentAuthor: autoResponseLog.commentAuthor,
      commentText: autoResponseLog.commentText,
      replyText: autoResponseLog.replyText,
      status: autoResponseLog.status,
      error: autoResponseLog.error,
      createdAt: autoResponseLog.createdAt,
      platform: accounts.platform,
      username: accounts.username,
      commentId: autoResponseLog.commentId,
      postContent: posts.content,
      metadata: posts.metadata,
      platformPostId: posts.platformPostId,
    })
    .from(autoResponseLog)
    .innerJoin(accounts, and(eq(autoResponseLog.accountId, accounts.id), eq(accounts.userId, session.userId)))
    .leftJoin(posts, eq(autoResponseLog.postId, posts.id))
    .orderBy(desc(autoResponseLog.id))
    .limit(100),
  db.select({ accountId: autoResponseLog.accountId, n: count() }).from(autoResponseLog)
    .innerJoin(accounts, and(eq(autoResponseLog.accountId, accounts.id), eq(accounts.userId, session.userId)))
    .where(and(ne(autoResponseLog.status, "failed"), gte(autoResponseLog.createdAt, day)))
    .groupBy(autoResponseLog.accountId)]);

  return NextResponse.json({
    items: rows.map(({ postContent, metadata, ...r }) => ({ ...r, postTitle: postContent == null ? null : postLabel({ content: postContent, metadata }).split("\n")[0].slice(0, 80) })),
    today: Object.fromEntries(today.map((t) => [t.accountId, t.n])),
  });
}
