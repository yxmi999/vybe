// Auto-replies to new comments on published posts (YouTube + Instagram).
// Called by the cron (/api/scheduler) for everyone, and by "Check now" on the
// Auto-Respond page for one user.
//
// Safety rules, in order of importance:
//  1. Never reply twice to the same comment. Each comment is claimed in
//     auto_response_log (UNIQUE account+comment) *before* the reply is sent,
//     so overlapping runs or a crash mid-run can't double-post.
//  2. Never reply to the account's own comments, or to threads the owner
//     already answered by hand.
//  3. One reply per comment even when several rules match, and one per person
//     per video, so nobody gets the same text over and over.
//  4. Never answer old comments (MAX_COMMENT_AGE_HOURS).
//  5. Cap replies per run and per day, per account: bursts get accounts flagged.
import axios from "axios";
import { db } from "./db";
import { autoResponses, autoResponseLog, accounts, posts } from "./schema";
import { eq, and, gte, isNotNull, desc, inArray, ne, sql } from "drizzle-orm";
import * as youtube from "./platforms/youtube";
import * as instagram from "./platforms/instagram";
import { getFreshInstagramToken, instagramErrorMessage, isInstagramRevoked } from "./instagram-account";
import { connectionState, getFreshYoutubeToken, markConnectionDead } from "./account-tokens";
import {
  AUTO_REPLY_PLATFORMS, CHECK_OVERLAP_MS, MAX_COMMENT_AGE_HOURS, MAX_REPLIES_PER_RUN, MAX_REPLIES_PER_DAY, POST_WINDOW_DAYS, MAX_POSTS_PER_RUN,
  MAX_TEMPLATE_LENGTH, pickRule, pickVariant, renderReply, parseDbTime,
} from "./auto-reply";

type Rule = typeof autoResponses.$inferSelect;
type Account = typeof accounts.$inferSelect;

/** A comment normalised across platforms. */
type Comment = {
  id: string;            // what we reply to (YouTube thread id / IG comment id)
  postId: number;
  text: string;
  author: string;
  at: number;            // ms
  isOwn: boolean;
  ownerReplied: boolean;
  canReply: boolean;
};

export type AutoResponderResult = { checked: number; replied: number; failed: number; skipped: number; errors: string[] };
type Run = { result: AutoResponderResult; deadline: number; youtubeQuotaOut: boolean };

const IN_A_ROW = 3; // failed replies before giving up on an account for this run
const YOUTUBE_LIMIT = "YouTube's daily limit for Vybe is used up. Replies continue tomorrow.";
const handle = (a: Account) => `@${a.username.replace(/^@/, "")}`;

const ytReason = (err: unknown): string => {
  if (!axios.isAxiosError(err)) return "";
  const e = (err.response?.data as { error?: { errors?: { reason?: string }[] } } | undefined)?.error;
  return e?.errors?.[0]?.reason ?? "";
};
const isQuota = (err: unknown) => /quota|rateLimit/i.test(ytReason(err));
const isGone = (err: unknown) =>
  /NotFound$|commentsDisabled/.test(ytReason(err)) || (err instanceof instagram.InstagramApiError && err.code === 100 && err.subcode === 33);

/** The platform turned us away before posting anything, so the comment can be tried again later. */
function refusedForNow(err: unknown): boolean {
  if (err instanceof instagram.InstagramApiError) return [4, 10, 17, 32, 190, 200, 613].includes(err.code ?? 0);
  return isQuota(err) || (axios.isAxiosError(err) && [401, 429].includes(err.response?.status ?? 0));
}

function problem(err: unknown): string {
  if (err instanceof instagram.InstagramApiError) {
    if ([4, 17, 32, 613].includes(err.code ?? 0)) return "Instagram is limiting how fast Vybe can work right now. It tries again on the next check.";
    return instagramErrorMessage(err);
  }
  if (isQuota(err)) return YOUTUBE_LIMIT;
  if (axios.isAxiosError(err)) {
    const s = err.response?.status;
    if (s === 401 || s === 403) return "YouTube refused access to the comments. Try reconnecting the account.";
    if (!s || s >= 500) return "The platform couldn't be reached. Vybe tries again on the next check.";
    return (err.response?.data as { error?: { message?: string } } | undefined)?.error?.message ?? err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** New comments on these posts. `complete` is false when some couldn't be read. */
async function loadComments(account: Account, token: string, list: { id: number; platformPostId: string | null }[], since: number, run: Run):
  Promise<{ comments: Comment[]; complete: boolean; error?: string }> {
  if (account.platform === "youtube") {
    const me = account.platformUserId!;
    const byVideo = new Map(list.map((p) => [p.platformPostId, p.id]));
    const r = await youtube.getChannelComments(token, me, since);
    return {
      complete: r.complete,
      comments: r.comments.filter((c) => byVideo.has(c.videoId)).map((c) => ({
        id: c.threadId, postId: byVideo.get(c.videoId)!, text: c.text ?? "", author: c.author ?? "", at: Date.parse(c.publishedAt),
        isOwn: c.authorChannelId === me, ownerReplied: c.replyAuthorIds.includes(me), canReply: c.canReply,
      })),
    };
  }
  const me = account.username.replace(/^@/, "").toLowerCase();
  const comments: Comment[] = [];
  let error: string | undefined;
  for (const post of list) {
    if (Date.now() > run.deadline) return { comments, complete: false, error };
    try {
      for (const c of await instagram.getComments(token, post.platformPostId!)) {
        comments.push({
          id: c.id, postId: post.id, text: c.text ?? "", author: c.username ?? "", at: Date.parse(c.timestamp),
          isOwn: c.username?.toLowerCase() === me, ownerReplied: c.replyUsernames.some((u) => u.toLowerCase() === me), canReply: true,
        });
      }
    } catch (err) {
      if (isGone(err)) continue; // a deleted post must not stop the others
      if (refusedForNow(err)) throw err;
      console.error(`[auto-responder] ${handle(account)} post ${post.id}:`, problem(err));
      error = problem(err);
    }
  }
  return { comments, complete: !error, error };
}

async function recentReplies(accountId: number) {
  const day = new Date(Date.now() - 86_400_000).toISOString().replace("T", " ").slice(0, 19);
  const [[today], answered] = await Promise.all([
    db.select({ n: sql<number>`count(*)` }).from(autoResponseLog)
      .where(and(eq(autoResponseLog.accountId, accountId), ne(autoResponseLog.status, "failed"), gte(autoResponseLog.createdAt, day))),
    db.select({ postId: autoResponseLog.postId, author: autoResponseLog.commentAuthor }).from(autoResponseLog)
      .where(and(eq(autoResponseLog.accountId, accountId), ne(autoResponseLog.status, "failed")))
      .orderBy(desc(autoResponseLog.id)).limit(5000),
  ]);
  return { today: Number(today?.n ?? 0), answered: new Set(answered.map((a) => `${a.postId}|${(a.author ?? "").toLowerCase()}`)) };
}

async function runForAccount(account: Account, rules: Rule[], run: Run) {
  const { result } = run;
  const started = Date.now();
  const ruleErrors = new Map<number, string>();
  const everyRule = (msg: string) => { for (const r of rules) ruleErrors.set(r.id, msg); };
  let done = true; // everything new was read and answered

  // Each rule only answers comments newer than when it was created, switched on
  // or last checked, and never old ones.
  const oldest = started - MAX_COMMENT_AGE_HOURS * 3_600_000;
  const cutoff = new Map(rules.map((r) => [r.id, Math.max(parseDbTime(r.createdAt), parseDbTime(r.lastCheckedAt), oldest)]));
  const since = Math.min(...cutoff.values());

  try {
    if (connectionState(account).needsReconnect || (account.platform === "youtube" && !account.platformUserId)) {
      throw new Error("The connection was lost. Reconnect the account and replies continue.");
    }
    if (account.platform === "youtube" && run.youtubeQuotaOut) throw new Error(YOUTUBE_LIMIT);

    const list = await db.select({ id: posts.id, platformPostId: posts.platformPostId })
      .from(posts)
      .where(and(eq(posts.accountId, account.id), eq(posts.status, "published"), isNotNull(posts.platformPostId),
        gte(posts.publishedAt, new Date(started - POST_WINDOW_DAYS * 86_400_000).toISOString())))
      .orderBy(desc(posts.publishedAt))
      .limit(account.platform === "youtube" ? 500 : MAX_POSTS_PER_RUN);

    if (list.length) {
      const token = account.platform === "youtube" ? await getFreshYoutubeToken(account) : await getFreshInstagramToken(account);
      const { comments, complete, error } = await loadComments(account, token, list, since, run);
      done = complete;
      if (error) everyRule(error);

      const { today, answered } = await recentReplies(account.id);
      let budget = Math.min(MAX_REPLIES_PER_RUN, MAX_REPLIES_PER_DAY - today), failedInARow = 0, held = 0;

      // Oldest first, so the earliest commenters are answered when the budget runs out.
      for (const c of comments.sort((a, b) => a.at - b.at)) {
        if (!(c.at > since)) continue;
        result.checked++;
        if (c.isOwn || c.ownerReplied || !c.canReply || !c.text.trim()) continue;
        const rule = pickRule(rules.filter((r) => c.at > cutoff.get(r.id)!), c.text);
        if (!rule) continue;
        const person = `${c.postId}|${c.author.toLowerCase()}`;
        if (c.author && answered.has(person)) continue;
        if (budget <= 0 || failedInARow >= IN_A_ROW || Date.now() > run.deadline) { held++; done = false; continue; }

        const reply = renderReply(pickVariant(rule.responseTemplate, c.id), { name: c.author }).slice(0, MAX_TEMPLATE_LENGTH);
        if (!reply) continue;

        // Claim the comment. If the row already exists, this comment was handled.
        const [claim] = await db.insert(autoResponseLog).values({
          ruleId: rule.id, accountId: account.id, postId: c.postId, commentId: c.id,
          commentAuthor: c.author, commentText: c.text.slice(0, 1000), replyText: reply, status: "pending",
        }).onConflictDoNothing().returning({ id: autoResponseLog.id });
        if (!claim) continue;

        budget--;
        try {
          if (account.platform === "youtube") await youtube.replyToComment(token, c.id, reply);
          else await instagram.replyToComment(token, c.id, reply);
        } catch (err) {
          if (refusedForNow(err)) {
            // Nothing was posted: give the comment back so a later check answers it.
            await db.delete(autoResponseLog).where(eq(autoResponseLog.id, claim.id));
            throw err;
          }
          // Anything else, a timeout included, may have gone through. Never risk a second reply.
          const msg = isGone(err) ? "The comment was deleted before the reply went out." : problem(err);
          await db.update(autoResponseLog).set({ status: "failed", error: msg.slice(0, 500) }).where(eq(autoResponseLog.id, claim.id));
          result.failed++;
          if (!isGone(err)) { failedInARow++; ruleErrors.set(rule.id, `A reply couldn't be sent: ${msg}`); }
          continue;
        }
        failedInARow = 0;
        answered.add(person);
        result.replied++;
        await db.update(autoResponseLog).set({ status: "sent" }).where(eq(autoResponseLog.id, claim.id));
        await db.update(autoResponses).set({
          repliesSent: sql`COALESCE(${autoResponses.repliesSent}, 0) + 1`, lastReplyAt: new Date().toISOString(),
        }).where(eq(autoResponses.id, rule.id));
      }
      result.skipped += held;
      if (held && budget <= 0) {
        result.errors.push(today + MAX_REPLIES_PER_RUN >= MAX_REPLIES_PER_DAY
          ? `${handle(account)} reached ${MAX_REPLIES_PER_DAY} replies in 24 hours. The rest wait until there's room.`
          : `${handle(account)} has more comments to answer. Vybe sends ${MAX_REPLIES_PER_RUN} replies at a time, and the rest go out on the next checks.`);
      }
    }
  } catch (err) {
    done = false;
    if (isQuota(err)) run.youtubeQuotaOut = true;
    if (isInstagramRevoked(err)) await markConnectionDead(account).catch(() => {});
    console.error(`[auto-responder] ${account.platform} account ${account.id}:`, problem(err));
    everyRule(problem(err));
  }

  // Move on only when nothing was left behind; otherwise the next run looks
  // again (the log stops repeats).
  for (const r of rules) {
    const next = Math.max(started - CHECK_OVERLAP_MS, parseDbTime(r.lastCheckedAt));
    await db.update(autoResponses).set({
      ...(done ? { lastCheckedAt: new Date(next).toISOString() } : {}),
      lastError: ruleErrors.get(r.id) ?? null,
      // Unless the rule was switched off and on during this run, which starts it afresh.
    }).where(and(eq(autoResponses.id, r.id), r.lastCheckedAt ? eq(autoResponses.lastCheckedAt, r.lastCheckedAt) : sql`1`));
  }
  for (const msg of new Set(ruleErrors.values())) result.errors.push(`${handle(account)}: ${msg}`);
}

/** Run every active rule, or only one user's rules when `userId` is given. */
export async function runAutoResponder(opts: { userId?: number; deadline?: number } = {}): Promise<AutoResponderResult> {
  const conds = [
    eq(autoResponses.isActive, true),
    eq(autoResponses.respondToComments, true),
    eq(accounts.isActive, true),
    inArray(accounts.platform, [...AUTO_REPLY_PLATFORMS]),
  ];
  if (opts.userId != null) conds.push(eq(accounts.userId, opts.userId));

  const rows = await db.select({ rule: autoResponses, account: accounts })
    .from(autoResponses)
    .innerJoin(accounts, eq(autoResponses.accountId, accounts.id))
    .where(and(...conds));

  const byAccount = new Map<number, { account: Account; rules: Rule[] }>();
  for (const { rule, account } of rows) {
    const entry = byAccount.get(account.id) ?? { account, rules: [] };
    entry.rules.push(rule);
    byAccount.set(account.id, entry);
  }

  const run: Run = {
    result: { checked: 0, replied: 0, failed: 0, skipped: 0, errors: [] },
    deadline: opts.deadline ?? Date.now() + 90_000, youtubeQuotaOut: false,
  };
  // Random order, so running out of time never hits the same accounts every time.
  const queue = [...byAccount.values()].sort(() => Math.random() - 0.5);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next = queue.shift(); next && Date.now() < run.deadline; next = queue.shift()) {
      await runForAccount(next.account, next.rules, run).catch((err) => {
        console.error(`[auto-responder] account ${next!.account.id}:`, err);
        run.result.errors.push(`${handle(next!.account)}: something went wrong. Vybe tries again on the next check.`);
      });
    }
  }));
  return run.result;
}
