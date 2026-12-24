/**
 * Connected-account checks (token refresh, dead connections, paused accounts)
 * with every platform faked and a throwaway database:  npm run test:accounts
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";

const dir = mkdtempSync(join(tmpdir(), "vybe-acc-"));
process.env.VYBE_DATA_DIR = dir;
process.env.TURSO_DATABASE_URL = "";
process.env.TURSO_AUTH_TOKEN = "";

let failures = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
}

// Nothing leaves this machine: every request gets `answer`.
let answer: { status: number; data: unknown } = { status: 200, data: {} };
let calls = 0;
let duringCall: (() => Promise<unknown>) | null = null;
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  calls++;
  await duringCall?.();
  const res = { data: answer.data, status: answer.status, statusText: "", headers: {}, config };
  if (answer.status >= 400) throw new AxiosError("failed", undefined, config, null, res);
  return res;
};

async function main() {
  const { migrate } = await import("../src/lib/migrate");
  const { client, db } = await import("../src/lib/db");
  const { accounts, posts } = await import("../src/lib/schema");
  const { eq } = await import("drizzle-orm");
  const { connectionState, getFreshYoutubeToken, getFreshTwitterToken } = await import("../src/lib/account-tokens");
  const { getFreshInstagramToken } = await import("../src/lib/instagram-account");
  const { runScheduler } = await import("../src/lib/scheduler");
  await migrate();
  await client.execute("INSERT INTO users (id, email, name, password_hash) VALUES (1,'a@example.com','a','x')");
  const now = Math.floor(Date.now() / 1000);
  const add = async (over: Partial<typeof accounts.$inferInsert>) =>
    (await db.insert(accounts).values({ userId: 1, platform: "youtube", username: "chan", accessToken: "old", refreshToken: "r1", tokenExpiry: now - 10, ...over }).returning())[0];
  const get = async (id: number) => (await db.select().from(accounts).where(eq(accounts.id, id)))[0];
  const fail = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

  // ── State shown to the user ──
  const st = (o: object) => connectionState({ platform: "youtube", accessToken: "t", refreshToken: "r", tokenExpiry: now - 5, isActive: true, ...o });
  check("expired hour-long token with a refresh token is fine", !st({}).needsReconnect);
  check("without one it needs reconnecting", st({ refreshToken: null }).needsReconnect);
  check("Instagram past its 60 days needs reconnecting", st({ platform: "instagram", refreshToken: null }).needsReconnect);
  check("Instagram within them is fine", !st({ platform: "instagram", refreshToken: null, tokenExpiry: now + 86400 }).needsReconnect);
  check("paused and disconnected are told apart", st({ isActive: false }).status === "paused" && st({ isActive: false, accessToken: "" }).status === "disconnected");

  // ── Refreshing ──
  let a = await add({});
  answer = { status: 200, data: { access_token: "new", expires_in: 3600 } };
  check("YouTube token refreshes and keeps its refresh token", (await getFreshYoutubeToken(a)) === "new" && (await get(a.id)).refreshToken === "r1");
  calls = 0;
  await getFreshYoutubeToken(await get(a.id));
  check("a fresh token isn't refreshed again", calls === 0);

  a = await add({});
  answer = { status: 503, data: {} };
  await fail(getFreshYoutubeToken(a));
  check("an outage doesn't mark the connection dead", !connectionState(await get(a.id)).needsReconnect);
  answer = { status: 400, data: { error: "invalid_grant" } };
  const msg = await fail(getFreshYoutubeToken(a));
  check("revoked access asks for a reconnect", /Reconnect YouTube/.test(msg) && connectionState(await get(a.id)).needsReconnect, msg);

  a = await add({ platform: "twitter" });
  duringCall = () => db.update(accounts).set({ accessToken: "theirs", refreshToken: "r2", tokenExpiry: now + 7000 }).where(eq(accounts.id, a.id));
  check("losing a refresh race uses the winner's token", (await getFreshTwitterToken(a)) === "theirs" && !connectionState(await get(a.id)).needsReconnect);
  duringCall = null;

  a = await add({ platform: "instagram", refreshToken: null, tokenExpiry: now + 86400 });
  answer = { status: 400, data: { error: { message: "Session invalidated", code: 190 } } };
  await fail(getFreshInstagramToken(a));
  check("Instagram access removed: asks for a reconnect", connectionState(await get(a.id)).needsReconnect);

  // ── TikTok ──
  const tiktok = await import("../src/lib/platforms/tiktok");
  const { getTiktokAccount } = await import("../src/lib/tiktok-account");
  const crypto = await import("crypto");
  Object.assign(process.env, { TIKTOK_CLIENT_KEY: "k", TIKTOK_CLIENT_SECRET: "s", TIKTOK_SCOPES: "", TIKTOK_REDIRECT_URI: "https://vybe.example/api/auth/tiktok" });
  const web = new URL(tiktok.getAuthUrl("st", "verifier")).searchParams;
  check("TikTok web login: no PKCE, always asks which account", !web.has("code_challenge") && web.get("disable_auto_auth") === "1" && web.get("state") === "st", [...web]);
  process.env.TIKTOK_REDIRECT_URI = "http://localhost:3000/api/auth/tiktok";
  const local = new URL(tiktok.getAuthUrl("st", "verifier")).searchParams;
  check("TikTok localhost login: hex SHA-256 challenge", local.get("code_challenge") === crypto.createHash("sha256").update("verifier").digest("hex"), [...local]);
  check("a switched-off posting permission is noticed", tiktok.missingPostingScopes("user.info.basic,video.upload").join() === "video.publish"
    && !tiktok.missingPostingScopes("user.info.basic,video.publish,video.upload").length);
  answer = { status: 200, data: { error: "invalid_grant", error_description: "Code expired" } };
  check("a refused TikTok code is an error even with status 200", /^invalid_grant: Code expired/.test(await fail(tiktok.exchangeCode("c", "v"))));
  a = await add({ platform: "tiktok" });
  const ttMsg = await fail(getTiktokAccount(1, a.id));
  check("TikTok access expired: asks for a reconnect", /Reconnect TikTok/.test(ttMsg) && connectionState(await get(a.id)).needsReconnect, ttMsg);
  a = await add({ platform: "tiktok" });
  answer = { status: 503, data: {} };
  await fail(getTiktokAccount(1, a.id));
  check("a TikTok outage doesn't mark the connection dead", !connectionState(await get(a.id)).needsReconnect);
  answer = { status: 200, data: { access_token: "new", refresh_token: "r2", expires_in: 7200 } };
  const fresh = await getTiktokAccount(1, a.id);
  check("TikTok token refreshes and stores the new refresh token", fresh?.accessToken === "new" && (await get(a.id)).refreshToken === "r2");
  answer = { status: 200, data: { data: { user: { open_id: "o", display_name: "Cool Name" }, creator_username: "cool.name" }, error: { code: "ok" } } };
  check("TikTok profile uses the real @handle", (await tiktok.getProfile("t")).username === "cool.name");

  // ── Paused and disconnected accounts never publish ──
  const paused = await add({ username: "@paused", isActive: false, tokenExpiry: now + 3600 });
  const gone = await add({ username: "gone", isActive: false, accessToken: "", refreshToken: null });
  const due = new Date(Date.now() - 60_000).toISOString();
  for (const x of [paused, gone]) await db.insert(posts).values({ accountId: x.id, platform: "youtube", content: "c", mediaUrls: '["/x.mp4"]', scheduledAt: due, status: "scheduled" });
  calls = 0;
  await runScheduler();
  const [p1, p2] = await db.select().from(posts);
  check("paused account: post stopped, nothing sent, reason given", calls === 0 && p1.status === "failed" && /^@paused is paused\. Resume/.test(p1.errorMessage ?? ""), p1);
  check("disconnected account: same", p2.status === "failed" && /^@gone is disconnected\. Reconnect/.test(p2.errorMessage ?? ""), p2);
  client.close();
}

main()
  .catch((e) => { console.error(e); failures++; })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows file lock */ }
    console.log(failures ? `\n✗ ${failures} check(s) failed` : "\n✓ all account checks passed");
    process.exit(failures ? 1 : 0);
  });
