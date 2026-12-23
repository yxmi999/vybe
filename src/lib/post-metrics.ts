// Shared per-post metrics fetching, used by the Analytics refresh
// (/api/analytics POST), the background refresh, the Auto-Pilot outcome tracker
// and the leaderboard.
import axios from "axios";
import { db, client } from "./db";
import { accounts, analytics, posts } from "./schema";
import { eq, inArray } from "drizzle-orm";
import * as instagram from "./platforms/instagram";
import * as twitter from "./platforms/twitter";
import * as tiktok from "./platforms/tiktok";
import * as youtube from "./platforms/youtube";
import { getFreshInstagramToken, instagramErrorMessage, isInstagramRevoked } from "./instagram-account";
import { getTiktokAccount, tiktokErrorMessage } from "./tiktok-account";
import { connectionState, getFreshTwitterToken, getFreshYoutubeToken, markConnectionDead } from "./account-tokens";

type Account = typeof accounts.$inferSelect;
type Post = Pick<typeof posts.$inferSelect, "id" | "platformPostId">;

export type PostMetrics = { likes: number; comments: number; shares: number; reach: number; impressions: number };

/** A sentence for the user about why numbers couldn't be read; the raw error goes to the log. */
export function metricsError(platform: string, err: unknown): string {
  if (platform === "tiktok" && err instanceof tiktok.TikTokApiError && err.code === "scope_not_authorized") {
    return "TikTok hasn't given Vybe permission to read video numbers.";
  }
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (/quota/i.test(JSON.stringify(err.response?.data ?? ""))) return "YouTube's daily limit is used up. Numbers update again tomorrow.";
    if (status === 401 || status === 403) return "The platform refused access. Try reconnecting this account.";
    if (status === 402 || status === 429) return "The platform isn't giving out numbers right now. Try again later.";
    return "Couldn't reach the platform. Try again in a moment.";
  }
  if (platform === "instagram") return instagramErrorMessage(err);
  if (platform === "tiktok") return tiktokErrorMessage(err);
  return err instanceof Error ? err.message : String(err);
}

// Ids per request. Instagram has no batch read.
const BATCH: Record<string, number> = { youtube: 50, twitter: 100, tiktok: 20, instagram: 1 };

/** Instagram's answer for a post that was deleted. */
const isInstagramGone = (err: unknown) => err instanceof instagram.InstagramApiError && err.code === 100 && err.subcode === 33;

/** Live numbers by platform id; ids missing from the result no longer exist there. */
async function fetchMetrics(account: Account, ids: string[]): Promise<Map<string, PostMetrics>> {
  switch (account.platform) {
    case "youtube": return youtube.getVideoMetrics(await getFreshYoutubeToken(account), ids);
    case "twitter": return twitter.getTweetMetrics(await getFreshTwitterToken(account), ids);
    case "tiktok": {
      const tt = await getTiktokAccount(account.userId!, account.id);
      if (!tt) throw new Error("TikTok account not found.");
      return tiktok.getVideoMetrics(tt.accessToken, ids);
    }
    default: {
      try {
        return new Map([[ids[0], await instagram.getPostInsights(await getFreshInstagramToken(account), ids[0])]]);
      } catch (err) {
        if (isInstagramGone(err)) return new Map();
        throw err;
      }
    }
  }
}

async function inParallel<T>(items: T[], width: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(width, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

export type RefreshResult = {
  refreshed: number;
  /** One entry per account whose numbers couldn't be read. */
  problems: { accountId: number; platform: string; username: string; error: string; needsReconnect: boolean }[];
  /** Posts the platform no longer has. Their last known numbers are kept. */
  missing: number[];
  /** Posts not reached before `deadline`. */
  skipped: number;
};

/** Read live numbers for these published posts and store them. Never throws. */
export async function refreshPosts(rows: { post: Post; account: Account }[], deadline = Infinity): Promise<RefreshResult> {
  const out: RefreshResult = { refreshed: 0, problems: [], missing: [], skipped: 0 };
  const byAccount = new Map<number, { account: Account; posts: Post[] }>();
  for (const { post, account } of rows) {
    if (!post.platformPostId || !BATCH[account.platform]) continue;
    const g = byAccount.get(account.id) ?? { account, posts: [] };
    g.posts.push(post);
    byAccount.set(account.id, g);
  }

  await inParallel([...byAccount.values()], 6, async ({ account, posts: list }) => {
    const report = (error: string, needsReconnect: boolean) => {
      if (!out.problems.some((p) => p.accountId === account.id)) {
        out.problems.push({ accountId: account.id, platform: account.platform, username: account.username, error, needsReconnect });
      }
    };
    if (connectionState(account).needsReconnect) { report("stopped updating because its connection was lost.", true); return; }

    const size = BATCH[account.platform];
    const batches = Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
    let failures = 0;
    const run = async (batch: Post[]) => {
      if (failures >= 3) return; // the account itself is the problem
      if (Date.now() > deadline) { out.skipped += batch.length; return; }
      try {
        const found = await fetchMetrics(account, batch.map((p) => p.platformPostId!));
        for (const post of batch) {
          const metrics = found.get(post.platformPostId!);
          if (metrics) { await upsertPostMetrics(post.id, metrics); out.refreshed++; }
          else {
            out.missing.push(post.id);
            // Checked just now, so the background refresh doesn't ask again right away.
            await db.update(analytics).set({ fetchedAt: new Date().toISOString() }).where(eq(analytics.postId, post.id));
          }
        }
      } catch (err) {
        const revoked = isInstagramRevoked(err);
        failures += revoked ? 3 : 1;
        if (revoked) await markConnectionDead(account).catch(() => {});
        console.error(`[metrics] ${account.platform} account ${account.id}:`, err instanceof Error ? err.message : err);
        const [now] = await db.select().from(accounts).where(eq(accounts.id, account.id)).limit(1).catch(() => []);
        report(metricsError(account.platform, err), now ? connectionState(now).needsReconnect : false);
      }
    };
    // The first request alone: it may refresh the token, which must not happen twice at once.
    if (batches[0]) await run(batches[0]);
    const [current] = await db.select().from(accounts).where(eq(accounts.id, account.id)).limit(1).catch(() => []);
    if (current) account = current;
    await inParallel(batches.slice(1), 4, run);
  });
  return out;
}

/** Upsert the metrics row for a post (one analytics row per post, latest wins). */
export async function upsertPostMetrics(postId: number, metrics: PostMetrics): Promise<void> {
  const [existing] = await db
    .select({ id: analytics.id })
    .from(analytics)
    .where(eq(analytics.postId, postId))
    .limit(1);
  if (existing) {
    await db.update(analytics).set({ ...metrics, fetchedAt: new Date().toISOString() }).where(eq(analytics.id, existing.id));
  } else {
    await db.insert(analytics).values({ postId, ...metrics });
  }
}

// ─── Background refresh (cron) ───────────────────────────────────────────────
// Keeps every user's analytics — and so the Goal check verdicts — current
// without anyone pressing "Refresh Metrics". Recent posts move fastest, so they
// refresh more often; older ones settle and are re-read rarely.

const REFRESH_WINDOW_DAYS = 30;

/**
 * Refresh up to `limit` posts whose metrics are stale. Posts under 3 days old
 * are stale after 2h; older ones after 12h. Every account gets a turn before
 * any gets a second, in random order: with "stalest first", posts that keep
 * failing would stay at the front and nobody else's would ever be read.
 */
export async function refreshStaleAnalytics(limit = 20): Promise<{ refreshed: number; errors: number }> {
  const since = new Date(Date.now() - REFRESH_WINDOW_DAYS * 86_400_000).toISOString();
  // julianday() reads both stored formats ("YYYY-MM-DD HH:MM:SS" and ISO).
  const res = await client.execute({
    sql: `SELECT id FROM (
            SELECT p.id, ROW_NUMBER() OVER (PARTITION BY p.account_id ORDER BY RANDOM()) AS turn FROM posts p
              JOIN accounts a ON a.id = p.account_id AND a.is_active = 1
             WHERE p.status = 'published' AND p.platform_post_id IS NOT NULL
               AND p.published_at >= ?
               AND (julianday('now') - COALESCE(julianday((SELECT MAX(an.fetched_at) FROM analytics an WHERE an.post_id = p.id)), 0)) * 24
                   >= CASE WHEN julianday('now') - julianday(p.published_at) < 3 THEN 2 ELSE 12 END
          ) ORDER BY turn, RANDOM() LIMIT ?`,
    args: [since, limit],
  });
  const ids = (res.rows as unknown as { id: number }[]).map((r) => Number(r.id));
  if (ids.length === 0) return { refreshed: 0, errors: 0 };

  const rows = await db.select({ post: posts, account: accounts }).from(posts)
    .innerJoin(accounts, eq(posts.accountId, accounts.id))
    .where(inArray(posts.id, ids));
  const r = await refreshPosts(rows);
  return { refreshed: r.refreshed, errors: r.problems.length };
}
