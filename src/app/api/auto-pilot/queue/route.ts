import { NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { posts, accounts } from "@/lib/schema";
import { eq, and, desc } from "drizzle-orm";

// The review queue = Auto-Pilot clips that landed as drafts awaiting approval.
export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rows = await db
    .select({ post: posts, account: accounts })
    .from(posts)
    .innerJoin(accounts, eq(posts.accountId, accounts.id))
    .where(and(eq(accounts.userId, session.userId), eq(posts.status, "draft")))
    .orderBy(desc(posts.createdAt));

  // One card per clip: the rows of a mass-posted clip (same group id) merge,
  // listing every account it will go to.
  type Item = {
    id: number; content: string; url: string | null; platform: string;
    account: { username: string; platform: string };
    targets: { postId: number; platform: string; username: string; offsetMin: number }[];
    confidence: number | null; viralityScore: number | null; viralityVerdict: string | null;
    clipRequested: boolean; autoPilotId: unknown; videoTitle: string; createdAt: string | null;
  };
  const byKey = new Map<string, Item>();
  for (const { post, account } of rows) {
    let meta: Record<string, unknown> = {};
    try { meta = post.metadata ? JSON.parse(post.metadata) : {}; } catch { /* ignore */ }
    if (meta.source !== "autopilot") continue;
    const target = {
      postId: post.id, platform: account.platform, username: account.username,
      offsetMin: typeof meta.offsetMin === "number" ? meta.offsetMin : 0,
    };
    const key = post.groupId ?? `p${post.id}`;
    const existing = byKey.get(key);
    if (existing) { existing.targets.push(target); continue; }
    let media: string[] = [];
    try { media = post.mediaUrls ? JSON.parse(post.mediaUrls) : []; } catch { /* ignore */ }
    byKey.set(key, {
      id: post.id,
      content: post.content,
      url: media[0] ?? null,
      platform: post.platform,
      account: { username: account.username, platform: account.platform },
      targets: [target],
      confidence: typeof meta.confidence === "number" ? meta.confidence : null,
      viralityScore: typeof meta.viralityScore === "number" ? meta.viralityScore : null,
      viralityVerdict: typeof meta.viralityVerdict === "string" ? meta.viralityVerdict : null,
      clipRequested: meta.clipRequested === true,
      autoPilotId: meta.autoPilotId ?? null,
      videoTitle: (meta.videoTitle as string) ?? post.content,
      createdAt: post.createdAt,
    });
  }
  const items = [...byKey.values()].map((it) => ({ ...it, targets: it.targets.sort((a, b) => a.offsetMin - b.offsetMin) }));

  return NextResponse.json({ items });
}
