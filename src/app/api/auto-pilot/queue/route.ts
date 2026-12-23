import { NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { posts, accounts, autoPilots } from "@/lib/schema";
import { eq, and, desc } from "drizzle-orm";
import { ensureAutoPilotColumns, releaseTimeFor } from "@/lib/auto-pilot";

// The review queue = Auto-Pilot clips that landed as drafts awaiting approval.
export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rows = await db
    .select({ post: posts, account: { id: accounts.id, username: accounts.username, platform: accounts.platform, isActive: accounts.isActive } })
    .from(posts)
    .innerJoin(accounts, eq(posts.accountId, accounts.id))
    .where(and(eq(accounts.userId, session.userId), eq(posts.status, "draft")))
    .orderBy(desc(posts.createdAt));

  // One card per clip: the rows of a mass-posted clip (same group id) merge,
  // listing every account it will go to.
  type Item = {
    id: number; content: string; url: string | null; platform: string;
    account: { username: string; platform: string };
    targets: { postId: number; accountId: number; platform: string; username: string; offsetMin: number; connected: boolean }[];
    confidence: number | null; viralityScore: number | null; viralityVerdict: string | null;
    clipRequested: boolean; autoPilotId: number | null; clipLength: number | null; streamTitle: string | null; videoTitle: string; createdAt: string | null;
  };
  const byKey = new Map<string, Item>();
  for (const { post, account } of rows) {
    let meta: Record<string, unknown> = {};
    try { meta = post.metadata ? JSON.parse(post.metadata) : {}; } catch { /* ignore */ }
    if (meta.source !== "autopilot") continue;
    const target = {
      postId: post.id, accountId: account.id, connected: account.isActive !== false, platform: account.platform, username: account.username,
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
      autoPilotId: typeof meta.autoPilotId === "number" ? meta.autoPilotId : null,
      clipLength: typeof meta.clipLength === "number" ? meta.clipLength : null,
      streamTitle: typeof meta.streamTitle === "string" ? meta.streamTitle : null,
      videoTitle: (meta.videoTitle as string) ?? post.content,
      createdAt: post.createdAt,
    });
  }
  // When each clip would go out if approved now: its pilot's next free post
  // time. Clips of one pilot share it; approving one moves the others along.
  await ensureAutoPilotColumns();
  const pilots = byKey.size
    ? await db.select().from(autoPilots).where(eq(autoPilots.userId, session.userId))
    : [];
  const slots = new Map<string, Promise<string>>();
  const items = await Promise.all([...byKey.values()].map(async (it) => {
    const targets = it.targets.sort((a, b) => a.offsetMin - b.offsetMin);
    const pilot = pilots.find((p) => p.id === it.autoPilotId);
    if (!pilot) return { ...it, targets, channel: null, nextSlot: null };
    const key = `${pilot.id}:${targets.map((t) => `${t.accountId}+${t.offsetMin}`).join()}`;
    if (!slots.has(key)) slots.set(key, releaseTimeFor(pilot, targets));
    return { ...it, targets, channel: pilot.channel, nextSlot: pilot.liveMode ? null : await slots.get(key)! };
  }));

  return NextResponse.json({ items });
}
