import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { accountStats, accounts } from "@/lib/schema";
import { eq, and } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import * as youtube from "@/lib/platforms/youtube";
import * as instagram from "@/lib/platforms/instagram";
import { getFreshInstagramToken, instagramErrorMessage, isInstagramRevoked } from "@/lib/instagram-account";
import { getTiktokAccount, tiktokErrorMessage } from "@/lib/tiktok-account";
import { getFreshTwitterToken, getFreshYoutubeToken, markConnectionDead } from "@/lib/account-tokens";
import axios from "axios";
import * as twitter from "@/lib/platforms/twitter";
import * as tiktok from "@/lib/platforms/tiktok";

async function upsertStat(
  accountId: number,
  stats: { followers: number; following: number; posts: number; views: number }
) {
  const fetchedAt = new Date().toISOString();
  const existing = await db
    .select({ id: accountStats.id })
    .from(accountStats)
    .where(eq(accountStats.accountId, accountId))
    .limit(1);

  if (existing.length > 0) {
    await db.update(accountStats)
      .set({ ...stats, fetchedAt })
      .where(eq(accountStats.accountId, accountId));
  } else {
    await db.insert(accountStats).values({ accountId, ...stats, fetchedAt });
  }
  return { accountId, ...stats, fetchedAt };
}

// GET — return cached stats for every account belonging to this user
export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rows = await db
    .select({ stat: accountStats, account: accounts })
    .from(accountStats)
    .innerJoin(
      accounts,
      and(eq(accountStats.accountId, accounts.id), eq(accounts.userId, session.userId))
    );

  return NextResponse.json(
    rows.map(({ stat, account }) => ({
      ...stat,
      platform: account.platform,
      username: account.username,
    }))
  );
}

// POST — refresh stats from every platform API, store, return results
export const maxDuration = 60;

/** A sentence for the user; the raw error goes to the log. */
function statsError(account: typeof accounts.$inferSelect, err: unknown): string {
  if (account.platform === "instagram") return instagramErrorMessage(err);
  if (account.platform === "tiktok") return tiktokErrorMessage(err);
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (/quota/i.test(JSON.stringify(err.response?.data ?? ""))) return "YouTube's daily limit is used up. Numbers update again tomorrow.";
    if (status === 401 || status === 403) return "The platform refused access. Try reconnecting this account.";
    if (status === 402 || status === 429) return "The platform isn't giving out numbers right now. Try again later.";
    return "Couldn't reach the platform. Try again in a moment.";
  }
  return err instanceof Error ? err.message : String(err);
}

export async function POST() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const userAccounts = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.userId, session.userId), eq(accounts.isActive, true)));

  const results: ReturnType<typeof upsertStat> extends Promise<infer T> ? T[] : never[] = [];
  const errors: { accountId: number; platform: string; error: string }[] = [];

  await Promise.all(userAccounts.map(async (account) => {
    try {
      let stats = { followers: 0, following: 0, posts: 0, views: 0 };

      if (account.platform === "youtube") {
        const token = await getFreshYoutubeToken(account);
        stats = await youtube.getChannelStats(token);
      } else if (account.platform === "instagram") {
        if (!account.platformUserId) throw new Error("Missing Instagram user ID — try reconnecting.");
        stats = await instagram.getAccountStats(await getFreshInstagramToken(account), account.platformUserId);
      } else if (account.platform === "twitter") {
        stats = await twitter.getUserStats(await getFreshTwitterToken(account));
      } else if (account.platform === "tiktok") {
        const tt = await getTiktokAccount(session.userId, account.id);
        if (!tt) return;
        stats = await tiktok.getUserStats(tt.accessToken);
      } else {
        return; // unsupported platform — skip silently
      }

      results.push(await upsertStat(account.id, stats));
    } catch (err) {
      if (isInstagramRevoked(err)) await markConnectionDead(account).catch(() => {});
      console.error(`[account-stats] ${account.platform} @${account.username}:`, err);
      errors.push({
        accountId: account.id,
        platform: account.platform,
        error: statsError(account, err),
      });
    }
  }));

  return NextResponse.json({ results, errors });
}
