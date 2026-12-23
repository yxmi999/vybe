import axios from "axios";
import crypto from "crypto";

const BASE = "https://api.twitter.com/2";
const MEDIA_BASE = "https://api.x.com/2/media/upload";

export function getAuthUrl(state: string, codeVerifier: string) {
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  const params = new URLSearchParams({
    response_type: "code",
    client_id: process.env.TWITTER_CLIENT_ID!,
    redirect_uri: process.env.TWITTER_REDIRECT_URI!,
    // media.write: attach videos/images (accounts connected before it was added
    // must reconnect to post media).
    scope: "tweet.read tweet.write users.read media.write offline.access",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://twitter.com/i/oauth2/authorize?${params}`;
}

export async function exchangeCode(code: string, codeVerifier: string) {
  const credentials = Buffer.from(
    `${process.env.TWITTER_CLIENT_ID}:${process.env.TWITTER_CLIENT_SECRET}`
  ).toString("base64");

  const res = await axios.post(
    "https://api.twitter.com/2/oauth2/token",
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: process.env.TWITTER_REDIRECT_URI!,
      code_verifier: codeVerifier,
    }),
    {
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    }
  );
  return res.data;
}

export async function refreshAccessToken(refreshToken: string): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}> {
  const credentials = Buffer.from(
    `${process.env.TWITTER_CLIENT_ID}:${process.env.TWITTER_CLIENT_SECRET}`
  ).toString("base64");

  try {
    const res = await axios.post(
      "https://api.twitter.com/2/oauth2/token",
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
      {
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );
    return res.data;
  } catch (err: unknown) {
    if (axios.isAxiosError(err) && err.response) {
      const detail = JSON.stringify(err.response.data);
      throw new Error(`Twitter token refresh failed (${err.response.status}): ${detail}`);
    }
    throw err;
  }
}

export async function getProfile(accessToken: string) {
  const res = await axios.get(`${BASE}/users/me`, {
    params: { "user.fields": "id,name,username,profile_image_url" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.data.data;
}

export async function getUserStats(accessToken: string) {
  const res = await axios.get(`${BASE}/users/me`, {
    params: { "user.fields": "public_metrics" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const m = res.data.data?.public_metrics ?? {};
  return {
    followers: m.followers_count ?? 0,
    following: m.following_count ?? 0,
    posts: m.tweet_count ?? 0,
    views: 0,
  };
}

export async function publishTweet(accessToken: string, text: string, mediaIds: string[] = []) {
  const body: Record<string, unknown> = { text };
  if (mediaIds.length) body.media = { media_ids: mediaIds };

  try {
    const res = await axios.post(`${BASE}/tweets`, body, {
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    return res.data.data.id as string;
  } catch (err: unknown) {
    if (axios.isAxiosError(err) && err.response) {
      const detail = JSON.stringify(err.response.data);
      throw new Error(`Twitter API ${err.response.status}: ${detail}`);
    }
    throw err;
  }
}

/** Thrown when an upload fails because the token lacks media.write. */
export class TwitterMediaScopeError extends Error {}

const CHUNK = 4 * 1024 * 1024; // multipart segments may be up to 8 MB; X recommends ≤5 MB

/**
 * Upload a video or image with X's v2 chunked flow (initialize → append →
 * finalize → poll status). Returns the media id to attach to a post.
 */
export async function uploadMedia(accessToken: string, data: Buffer, mimeType: string): Promise<string> {
  const auth = { Authorization: `Bearer ${accessToken}` };
  const isVideo = mimeType.startsWith("video/");
  const category = isVideo ? "tweet_video" : mimeType === "image/gif" ? "tweet_gif" : "tweet_image";

  async function call(url: string, init: RequestInit) {
    const res = await fetch(url, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        const detail = JSON.stringify(body);
        if (/scope|media\.write|Unauthorized|Forbidden/i.test(detail) && !/longer than/i.test(detail)) {
          throw new TwitterMediaScopeError("X needs permission to upload media. Reconnect X on the Accounts page, then retry.");
        }
      }
      throw new Error(`X media upload ${res.status}: ${JSON.stringify(body)}`);
    }
    return body as { data?: { id?: string; processing_info?: { state: string; check_after_secs?: number } } };
  }

  const init = await call(`${MEDIA_BASE}/initialize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ media_type: mimeType, total_bytes: data.length, media_category: category }),
  });
  const id = init.data?.id;
  if (!id) throw new Error("X didn't return a media id.");

  for (let i = 0, seg = 0; i < data.length; i += CHUNK, seg++) {
    const form = new FormData();
    form.append("segment_index", String(seg));
    form.append("media", new Blob([new Uint8Array(data.subarray(i, i + CHUNK))], { type: mimeType }), "chunk");
    await call(`${MEDIA_BASE}/${id}/append`, { method: "POST", body: form });
  }

  const fin = await call(`${MEDIA_BASE}/${id}/finalize`, { method: "POST" });
  let info = fin.data?.processing_info;
  const deadline = Date.now() + 5 * 60_000;
  while (info && (info.state === "pending" || info.state === "in_progress")) {
    if (Date.now() > deadline) throw new Error("X is still processing the video. Try again in a few minutes.");
    await new Promise((r) => setTimeout(r, Math.max(1, info!.check_after_secs ?? 2) * 1000));
    const st = await call(`${MEDIA_BASE}?command=STATUS&media_id=${encodeURIComponent(id)}`, { method: "GET" });
    info = st.data?.processing_info;
  }
  if (info?.state === "failed") throw new Error("X couldn't process this video. It may be too long or in an unsupported format.");
  return id;
}

/** Numbers for up to 100 posts. Deleted posts are left out. */
export async function getTweetMetrics(accessToken: string, tweetIds: string[]) {
  const res = await axios.get<{ data?: { id: string; public_metrics: Record<string, number> }[] }>(`${BASE}/tweets`, {
    params: { ids: tweetIds.join(","), "tweet.fields": "public_metrics" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return new Map((res.data.data ?? []).map(({ id, public_metrics: m }) => [id, {
    likes: m.like_count ?? 0,
    comments: m.reply_count ?? 0,
    shares: m.retweet_count ?? 0,
    impressions: m.impression_count ?? 0,
    reach: m.impression_count ?? 0,
  }]));
}
