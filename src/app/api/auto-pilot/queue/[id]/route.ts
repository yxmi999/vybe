import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { db, client } from "@/lib/db";
import { posts, accounts } from "@/lib/schema";
import { eq, and, inArray } from "drizzle-orm";
import { deleteStored } from "@/lib/storage";

// Approve (schedule it) or reject (discard the clip) one review-queue item.
// Ownership is enforced by joining through the user's accounts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const postId = Number(id);
  if (!Number.isFinite(postId)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  // Confirm this draft belongs to the caller (post.account.userId === user).
  const row = (await db
    .select({ post: posts, account: accounts })
    .from(posts)
    .innerJoin(accounts, eq(posts.accountId, accounts.id))
    .where(and(eq(posts.id, postId), eq(accounts.userId, session.userId)))
    .limit(1))[0];
  if (!row) return NextResponse.json({ error: "Clip not found" }, { status: 404 });

  const { action, scheduledAt } = await req.json().catch(() => ({}));

  // The whole clip: every draft row in its group (one per target account).
  const group = row.post.groupId
    ? (await db
        .select({ post: posts })
        .from(posts)
        .innerJoin(accounts, eq(posts.accountId, accounts.id))
        .where(and(eq(posts.groupId, row.post.groupId), eq(accounts.userId, session.userId), eq(posts.status, "draft"))))
        .map((r) => r.post)
    : [row.post];
  const ids = group.map((p) => p.id);

  if (action === "approve") {
    const base = new Date(typeof scheduledAt === "string" && scheduledAt ? scheduledAt : Date.now());
    if (Number.isNaN(base.getTime())) return NextResponse.json({ error: "Pick a valid time." }, { status: 400 });
    // Each platform keeps its stagger relative to the chosen time.
    for (const p of group) {
      let offsetMin = 0;
      try { offsetMin = Number(JSON.parse(p.metadata ?? "{}").offsetMin) || 0; } catch { /* 0 */ }
      await db.update(posts)
        .set({ status: "scheduled", scheduledAt: new Date(base.getTime() + offsetMin * 60_000).toISOString() })
        .where(eq(posts.id, p.id));
    }
    return NextResponse.json({ ok: true, status: "scheduled", scheduledAt: base.toISOString(), count: ids.length });
  }

  if (action === "reject") {
    // Discard the rendered file + its ledger row, then drop the drafts. Only
    // delete files no other (non-rejected) post still uses.
    const media = new Set<string>();
    for (const p of group) {
      try { for (const u of JSON.parse(p.mediaUrls ?? "[]")) media.add(u); } catch { /* ignore */ }
    }
    await db.delete(posts).where(inArray(posts.id, ids));
    for (const url of media) {
      const still = await client.execute({ sql: "SELECT 1 FROM posts WHERE media_urls LIKE ? LIMIT 1", args: [`%${url}%`] });
      if (still.rows.length) continue;
      await deleteStored(url).catch(() => {});
      await client.execute({ sql: "DELETE FROM clips WHERE url = ?", args: [url] }).catch(() => {});
    }
    return NextResponse.json({ ok: true, status: "rejected", count: ids.length });
  }

  return NextResponse.json({ error: "action must be 'approve' or 'reject'" }, { status: 400 });
}
