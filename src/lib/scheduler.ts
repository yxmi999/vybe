import { db, client } from "./db";
import { posts, accounts, analytics } from "./schema";
import { eq, and, lte } from "drizzle-orm";
import axios from "axios";
import * as instagram from "./platforms/instagram";
import * as twitter from "./platforms/twitter";
import * as tiktok from "./platforms/tiktok";
import * as youtube from "./platforms/youtube";
import { getFreshInstagramToken, instagramErrorMessage } from "./instagram-account";
import { getTiktokAccount, tiktokErrorMessage } from "./tiktok-account";
import { resolveToTempFile } from "./storage";
import os from "os";
import path from "path";
import { readFile, unlink } from "fs/promises";

const MIME: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/mp4",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
};
function mimeOf(url: string): string {
  const ext = url.split("?")[0].split(".").pop()?.toLowerCase() ?? "";
  return MIME[ext] ?? "application/octet-stream";
}

/** Read a stored media file (local /uploads/ or blob URL) into memory. */
async function loadMedia(url: string): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), `vybe-post-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    await resolveToTempFile(url, tmp);
    return await readFile(tmp);
  } finally {
    unlink(tmp).catch(() => {});
  }
}

const TRANSIENT_CODES = new Set(["ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN"]);

function isTransient(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err) {
    return TRANSIENT_CODES.has((err as { code: string }).code);
  }
  return false;
}

async function withRetry<T>(fn: () => Promise<T>, retries = 3, delayMs = 2000): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransient(err) || i === retries - 1) break;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}

async function getFreshTwitterToken(account: typeof accounts.$inferSelect): Promise<string> {
  const expiresAt = account.tokenExpiry ?? 0;
  const now = Math.floor(Date.now() / 1000);
  if (expiresAt - now > 300) return account.accessToken;

  if (!account.refreshToken) {
    throw new Error("Twitter token expired and no refresh token available. Please reconnect your Twitter account.");
  }

  const tokens = await twitter.refreshAccessToken(account.refreshToken);
  await db.update(accounts).set({
    accessToken: tokens.access_token,
    ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
    tokenExpiry: now + (tokens.expires_in ?? 7200),
  }).where(eq(accounts.id, account.id));

  return tokens.access_token;
}

async function getFreshYoutubeToken(account: typeof accounts.$inferSelect): Promise<string> {
  // Refresh if token expires within the next 5 minutes
  const expiresAt = account.tokenExpiry ?? 0;
  const now = Math.floor(Date.now() / 1000);
  if (expiresAt - now > 300) return account.accessToken;

  if (!account.refreshToken) throw new Error("YouTube token expired and no refresh token available. Please reconnect your YouTube account.");

  const tokens = await youtube.refreshAccessToken(account.refreshToken);
  await db.update(accounts).set({
    accessToken: tokens.access_token,
    tokenExpiry: now + (tokens.expires_in ?? 3600),
  }).where(eq(accounts.id, account.id));

  return tokens.access_token;
}

type PostRow = typeof posts.$inferSelect;
type AccountRow = typeof accounts.$inferSelect;

// A post moves scheduled → publishing → published/failed. Claiming it first
// (an atomic conditional UPDATE) means the cron and "Post now" can never both
// publish the same post, even if they run at the same moment.
async function claimPost(postId: number): Promise<boolean> {
  const res = await client.execute({
    sql: "UPDATE posts SET status = 'publishing' WHERE id = ? AND status = 'scheduled'",
    args: [postId],
  });
  return res.rowsAffected > 0;
}

// A post stuck in 'publishing' means the run publishing it died (timeout,
// deploy). It may or may not have gone out, so don't retry blindly.
const STUCK_PUBLISHING_MS = 30 * 60_000;

/** Publish every due post, or only one user's when `userId` is given. */
export async function runScheduler(userId?: number) {
  const now = new Date().toISOString();

  await db
    .update(posts)
    .set({ status: "failed", errorMessage: "Publishing was interrupted. Check the platform to see whether it went out before retrying." })
    .where(and(eq(posts.status, "publishing"), lte(posts.scheduledAt, new Date(Date.now() - STUCK_PUBLISHING_MS).toISOString())));

  const due = await db
    .select({ post: posts, account: accounts })
    .from(posts)
    .innerJoin(accounts, eq(posts.accountId, accounts.id))
    .where(and(eq(posts.status, "scheduled"), lte(posts.scheduledAt, now), userId == null ? undefined : eq(accounts.userId, userId)));

  for (const { post, account } of due) {
    if (!(await claimPost(post.id))) continue; // already taken by another run / Post now
    await publishClaimed(post, account);
  }
}

/** Publish one post immediately (the "Post now" button). Returns the updated row. */
export async function publishPostNow(postId: number): Promise<PostRow | null> {
  const [row] = await db
    .select({ post: posts, account: accounts })
    .from(posts)
    .innerJoin(accounts, eq(posts.accountId, accounts.id))
    .where(eq(posts.id, postId))
    .limit(1);
  if (!row) return null;
  if (await claimPost(postId)) await publishClaimed(row.post, row.account);
  const [after] = await db.select().from(posts).where(eq(posts.id, postId)).limit(1);
  return after ?? null;
}

async function publishClaimed(post: PostRow, account: AccountRow) {
    try {
      const mediaUrls: string[] = post.mediaUrls ? JSON.parse(post.mediaUrls) : [];
      let platformPostId: string | null = null;
      let metaPatch: Record<string, unknown> | null = null;

      if (account.platform === "twitter") {
        const twitterToken = await getFreshTwitterToken(account);
        try {
          // One video, or up to 4 images, uploaded first and attached.
          const video = mediaUrls.find(instagram.isVideoUrl);
          const toUpload = video ? [video] : mediaUrls.slice(0, 4);
          const mediaIds: string[] = [];
          for (const url of toUpload) {
            const buf = await loadMedia(url);
            mediaIds.push(await twitter.uploadMedia(twitterToken, buf, mimeOf(url)));
          }
          platformPostId = await withRetry(() =>
            twitter.publishTweet(twitterToken, post.content, mediaIds)
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("invalid_grant") || msg.includes("Token has been expired")) {
            throw new Error("Twitter token expired and could not be refreshed. Please reconnect your Twitter account in Settings → Connected Accounts.");
          }
          if (msg.includes("402") || (err as { response?: { status?: number } })?.response?.status === 402) {
            throw new Error("Twitter API requires a paid plan (Basic at $100/month) to post tweets. Upgrade at developer.twitter.com/en/portal/products.");
          }
          throw err;
        }
      } else if (account.platform === "instagram") {
        if (!account.platformUserId) throw new Error("Missing Instagram account ID — reconnect Instagram on the Accounts page.");
        if (mediaUrls.length === 0) throw new Error("Instagram needs a video (Reel) or at least one image. Add media in the compose form.");
        // Videos always go out as Reels (Instagram retired plain feed videos). A Reel is a single video; otherwise publish the images (carousel if several).
        const video = mediaUrls.find(instagram.isVideoUrl);
        const media = video ? [video] : mediaUrls.filter((u) => !instagram.isVideoUrl(u)).slice(0, 10);
        const accessToken = await getFreshInstagramToken(account);
        // No withRetry: a network blip after media_publish succeeded would double-post.
        try {
          platformPostId = await instagram.publishMedia(accessToken, account.platformUserId, {
            caption: post.content,
            mediaUrls: media,
          });
        } catch (err) {
          throw new Error(instagramErrorMessage(err));
        }
      } else if (account.platform === "tiktok") {
        // Scheduled TikToks go to the creator's TikTok inbox as a draft: TikTok
        // notifies them and they finish posting in the app. (Publishing straight
        // to the profile needs TikTok's posting screen, so it's "Post now" only.)
        const video = mediaUrls.find(instagram.isVideoUrl);
        if (!video) throw new Error("TikTok needs a video.");
        try {
          const tt = await getTiktokAccount(account.userId!, account.id);
          if (!tt) throw new Error("TikTok account not found — reconnect it on the Accounts page.");
          const publishId = await tiktok.postVideo(tt.accessToken, await loadMedia(video), "inbox");
          metaPatch = { mode: "inbox", publishId };
        } catch (err) {
          throw new Error(tiktokErrorMessage(err));
        }
      } else if (account.platform === "youtube") {
        const videoPath = mediaUrls.find(instagram.isVideoUrl) ?? mediaUrls[0];
        if (!videoPath) throw new Error("YouTube requires a video file. Upload a video in the compose form.");
        const meta = post.metadata ? JSON.parse(post.metadata) : {};
        const title = meta.videoTitle || post.content.slice(0, 100);
        const accessToken = await getFreshYoutubeToken(account);
        platformPostId = await withRetry(() =>
          youtube.uploadVideo(
            accessToken,
            videoPath,
            title,
            post.content,
            meta.isShort ?? false,
            meta.tags ?? [],
            meta.category ?? "22",
            meta.privacy ?? "public"
          )
        );
      }

      await db
        .update(posts)
        .set({
          status: "published", platformPostId, publishedAt: new Date().toISOString(),
          ...(metaPatch ? { metadata: JSON.stringify({ ...(post.metadata ? JSON.parse(post.metadata) : {}), ...metaPatch }) } : {}),
        })
        .where(eq(posts.id, post.id));

      if (platformPostId) {
        await db.insert(analytics).values({ postId: post.id });
      }
    } catch (err: unknown) {
      let message = err instanceof Error ? err.message : String(err);
      if (axios.isAxiosError(err) && err.response && !message.includes("Twitter API")) {
        message = `HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}`;
      } else if (isTransient({ code: (err as { code?: string })?.code })) {
        message = `Network error (${(err as { code?: string })?.code ?? "ENOTFOUND"}): Could not reach the platform API. The post will retry on the next scheduler run.`;
      }
      console.error(`[scheduler] Post ${post.id} failed:`, message);
      await db
        .update(posts)
        .set({ status: "failed", errorMessage: message })
        .where(eq(posts.id, post.id));
    }
}
