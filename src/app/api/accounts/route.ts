import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { accounts, autoPilots, autoResponses, posts, publicAccountColumns } from "@/lib/schema";
import { eq, and, ne, count, min } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import * as tiktok from "@/lib/platforms/tiktok";
import { getTiktokAccount } from "@/lib/tiktok-account";
import { connectionState } from "@/lib/account-tokens";
import { ensureAutoPilotColumns } from "@/lib/auto-pilot";
import { parseTargets } from "@/lib/post-targets";

async function auth() {
  const session = await getServerSession();
  if (!session) return null;
  return session;
}

// The accounts that can be used right now, or with ?all=1 (the Accounts page)
// every one, including paused and disconnected, with what depends on it.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const all = req.nextUrl.searchParams.get("all") === "1";

  const rows = await db
    .select({ pub: publicAccountColumns, full: accounts })
    .from(accounts)
    .where(and(eq(accounts.userId, session.userId), all ? undefined : ne(accounts.isActive, false)))
    .orderBy(accounts.createdAt);
  const list = rows.map(({ pub, full }) => ({ ...pub, ...connectionState(full) }));
  if (!all) return NextResponse.json(list);

  await ensureAutoPilotColumns();
  const [planned, pilots, rules] = await Promise.all([
    db.select({ id: posts.accountId, n: count(), next: min(posts.scheduledAt) }).from(posts)
      .innerJoin(accounts, eq(posts.accountId, accounts.id))
      .where(and(eq(accounts.userId, session.userId), eq(posts.status, "scheduled"))).groupBy(posts.accountId),
    db.select().from(autoPilots).where(and(eq(autoPilots.userId, session.userId), eq(autoPilots.enabled, true))),
    db.select({ id: autoResponses.accountId, n: count() }).from(autoResponses)
      .innerJoin(accounts, eq(autoResponses.accountId, accounts.id))
      .where(and(eq(accounts.userId, session.userId), eq(autoResponses.isActive, true))).groupBy(autoResponses.accountId),
  ]);
  return NextResponse.json(list.map((a) => ({
    ...a,
    scheduled: planned.find((p) => p.id === a.id)?.n ?? 0,
    nextPostAt: planned.find((p) => p.id === a.id)?.next ?? null,
    pilots: pilots.filter((p) => parseTargets(p.targets, p.targetAccountId).some((t) => t.accountId === a.id)).map((p) => p.channel),
    replyRules: rules.find((r) => r.id === a.id)?.n ?? 0,
  })));
}

export async function DELETE(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await req.json();
  const [acct] = await db
    .select({ platform: accounts.platform, accessToken: accounts.accessToken })
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.userId, session.userId)))
    .limit(1);
  if (!acct) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (acct.platform === "tiktok" && acct.accessToken) {
    // Refresh first: TikTok can't revoke with an expired token.
    await getTiktokAccount(session.userId, id).then((t) => t && tiktok.revokeAccess(t.accessToken)).catch((err) => console.error("[accounts] tiktok revoke failed:", err?.message));
  }
  // Soft-delete keeps posts/analytics history, but the OAuth tokens are wiped so
  // Vybe can no longer act on the platform account. Reconnecting stores new ones.
  await db
    .update(accounts)
    .set({ isActive: false, accessToken: "", refreshToken: null, tokenExpiry: null })
    .where(and(eq(accounts.id, id), eq(accounts.userId, session.userId)));
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id, isActive } = await req.json();
  // A disconnected account has no tokens; it can only come back by reconnecting.
  const where = isActive
    ? and(eq(accounts.id, id), eq(accounts.userId, session.userId), ne(accounts.accessToken, ""))
    : and(eq(accounts.id, id), eq(accounts.userId, session.userId));
  const changed = await db.update(accounts).set({ isActive: !!isActive }).where(where).returning({ id: accounts.id });
  if (!changed.length) return NextResponse.json({ error: isActive ? "This account is disconnected. Reconnect it to use it again." : "Account not found" }, { status: 409 });
  // Comments from while it was paused stay unanswered.
  if (isActive) await db.update(autoResponses).set({ lastCheckedAt: new Date().toISOString() }).where(eq(autoResponses.accountId, id));
  return NextResponse.json({ ok: true });
}
