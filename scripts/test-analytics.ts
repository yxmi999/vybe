/**
 * Analytics checks (reading numbers from each platform, and the page's
 * calculations) with every platform faked:  npm run test:analytics
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";

const dir = mkdtempSync(join(tmpdir(), "vybe-an-"));
process.env.VYBE_DATA_DIR = dir;
process.env.TURSO_DATABASE_URL = "";
process.env.TURSO_AUTH_TOKEN = "";

let failures = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
}

// Nothing leaves this machine: every request is answered here.
type Answer = { status?: number; data: unknown };
let respond: (url: string, c: InternalAxiosRequestConfig) => Answer = () => ({ data: {} });
let calls: string[] = [];
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = config.url ?? "";
  calls.push(url);
  const { status = 200, data } = respond(url, config);
  const res = { data, status, statusText: "", headers: {}, config };
  if (status >= 400) throw new AxiosError("failed", undefined, config, null, res);
  return res;
};

async function main() {
  const { migrate } = await import("../src/lib/migrate");
  const { client, db } = await import("../src/lib/db");
  const { accounts, analytics, posts } = await import("../src/lib/schema");
  const { eq } = await import("drizzle-orm");
  const { refreshPosts, refreshStaleAnalytics } = await import("../src/lib/post-metrics");
  const { parseBigIds } = await import("../src/lib/platforms/tiktok");
  const view = await import("../src/lib/analytics-view");
  const { parseAmount } = await import("../src/lib/performance");
  await migrate();
  await client.execute("INSERT INTO users (id, email, name, password_hash) VALUES (1,'a@example.com','a','x')");

  const nowSec = Math.floor(Date.now() / 1000);
  const old = "2020-01-01T00:00:00.000Z";
  const account = async (o: Partial<typeof accounts.$inferInsert> = {}) =>
    (await db.insert(accounts).values({ userId: 1, platform: "youtube", username: "chan", accessToken: "tok", refreshToken: "r", tokenExpiry: nowSec + 9000, ...o }).returning())[0];
  const add = async (a: typeof accounts.$inferSelect, id: string) => {
    const [post] = await db.insert(posts).values({ accountId: a.id, platform: a.platform, content: id, scheduledAt: old, status: "published", platformPostId: id, publishedAt: new Date().toISOString() }).returning();
    await db.insert(analytics).values({ postId: post.id, likes: 5, impressions: 500, reach: 500, fetchedAt: old });
    return { post, account: a };
  };
  const stored = async (id: number) => (await db.select().from(analytics).where(eq(analytics.postId, id)))[0];

  // ── Reading numbers ──
  const yt = await account();
  const rows = await Promise.all(Array.from({ length: 60 }, (_, i) => add(yt, `v${i}`)));
  calls = [];
  respond = (_u, c) => ({ data: { items: (c.params.id as string).split(",").filter((id) => id !== "v3").map((id) => ({ id, statistics: { viewCount: "1000", likeCount: "9" } })) } });
  let r = await refreshPosts(rows);
  check("60 YouTube videos take 2 requests, not 60", calls.length === 2 && r.refreshed === 59, { calls: calls.length, r });
  const gone = await stored(rows[3].post.id);
  check("a deleted video keeps its last numbers", gone.impressions === 500 && gone.fetchedAt !== old && r.missing[0] === rows[3].post.id, gone);
  check("others are updated", (await stored(rows[4].post.id)).impressions === 1000);

  const x = await account({ platform: "twitter", accessToken: "old", tokenExpiry: nowSec - 5 });
  const xr = await add(x, "77");
  let auth = "";
  respond = (u, c) => u.includes("oauth2/token") ? { data: { access_token: "new", refresh_token: "r2", expires_in: 7200 } }
    : (auth = String(c.headers.Authorization), { data: { data: [{ id: "77", public_metrics: { like_count: 1, impression_count: 42 } }] } });
  r = await refreshPosts([xr]);
  check("X renews an expired token first", auth === "Bearer new" && (await stored(xr.post.id)).impressions === 42, { auth, r });

  const big = "7301234567890123457";
  const tt = await account({ platform: "tiktok" });
  const tr = await add(tt, big);
  calls = [];
  respond = (_u, c) => ({ data: { data: { videos: (JSON.parse(c.data).filters.video_ids as string[]).map((id) => ({ id, view_count: 88 })) }, error: { code: "ok" } } });
  await refreshPosts([tr]);
  check("TikTok asks for the exact video", calls[0].endsWith("/video/query/") && (await stored(tr.post.id)).impressions === 88, calls);
  const parsed = parseBigIds(`{"data":{"publicaly_available_post_id":[${big}],"n":12}}`) as { data: { publicaly_available_post_id: string[]; n: number } };
  check("TikTok ids aren't rounded", parsed.data.publicaly_available_post_id[0] === big && parsed.data.n === 12, parsed);

  const ig = await account({ platform: "instagram", refreshToken: null, tokenExpiry: nowSec + 50 * 86400 });
  const irs = await Promise.all(["1", "2", "3"].map((i) => add(ig, i)));
  respond = (u) => u.includes("/2/") ? { status: 400, data: { error: { message: "gone", code: 100, error_subcode: 33 } } }
    : { data: { data: [{ name: "views", values: [{ value: 7 }] }, { name: "reach", values: [{ value: 6 }] }] } };
  r = await refreshPosts(irs);
  check("a deleted Instagram post doesn't stop the others", r.refreshed === 2 && r.missing.length === 1 && !r.problems.length, r);
  calls = [];
  respond = () => ({ status: 400, data: { error: { message: "removed", code: 190 } } });
  r = await refreshPosts(irs);
  check("removed access: one try, then asks to reconnect", calls.length === 1 && r.problems.length === 1 && r.problems[0].needsReconnect, { calls, r });

  respond = () => ({ status: 403, data: { error: { errors: [{ reason: "quotaExceeded" }] } } });
  r = await refreshPosts(rows);
  check("errors are readable, one per account, numbers kept", r.problems.length === 1 && /daily limit/.test(r.problems[0].error) && (await stored(rows[4].post.id)).impressions === 1000, r.problems);
  calls = [];
  r = await refreshPosts(rows, Date.now() - 1);
  check("stops at the time limit and says how many are left", calls.length === 0 && r.skipped === 60, r);

  // ── Background refresh ──
  await client.execute({ sql: "UPDATE analytics SET fetched_at = ?", args: [old] });
  const other = await account({ username: "other" });
  const or = await add(other, "ok1");
  await client.execute({ sql: "UPDATE analytics SET fetched_at = '2021-01-01T00:00:00.000Z' WHERE post_id = ?", args: [or.post.id] });
  respond = (_u, c) => String(c.params?.id ?? "").includes("ok1") ? { data: { items: [{ id: "ok1", statistics: { viewCount: "3" } }] } } : { status: 500, data: {} };
  await refreshStaleAnalytics(6);
  check("failing posts can't block another account", (await stored(or.post.id)).impressions === 3);

  // ── Page calculations ──
  const now = new Date(2026, 5, 17, 12).getTime(), DAY = 86_400_000;
  const v = (daysAgo: number, views: number, platform = "youtube", hour = 12) => {
    const d = new Date(now - daysAgo * DAY); d.setHours(hour, 0, 0, 0);
    return { platform, views, at: d.getTime() };
  };
  const some = [v(1, 10), v(29, 20), v(31, 40), v(59, 80), v(400, 1)];
  check("periods and the one before", view.inPeriod(some, "30", now).length === 2 && view.inPeriod(some, "30", now, 1).length === 2 && view.inPeriod(some, "all", now).length === 5);
  for (const p of ["7", "30", "90", "all"] as const) {
    const vs = view.inPeriod(some, p, now), { buckets } = view.viewsByDate(vs, p, now);
    check(`chart (${p}) adds up`, buckets.reduce((s, b) => s + b.views, 0) === vs.reduce((s, a) => s + a.views, 0), buckets.length);
  }
  check("chart: 30 daily bars", view.viewsByDate(some.slice(0, 2), "30", now).buckets.length === 30);
  check("axis tops are round", view.niceMax(1700) === 2000 && view.niceMax(3) === 4 && view.niceMax(99) === 100 && view.niceMax(0) === 4);
  const timed = [3, 4, 5].flatMap((d) => [v(d, 100, "youtube", 9), v(d, 300, "youtube", 20), v(d, 1e6, "tiktok", 9), v(d, 3e6, "tiktok", 20)]);
  const slots = view.postingTimes([...timed, v(0, 9e9, "youtube", 9)], "hour", now);
  check("posting time: evening wins on both platforms, today's video ignored", view.bestSlot(slots)?.label === "Evening" && slots[0].videos === 6, slots);
  check("posting time: nothing claimed from 2 videos", view.bestSlot(view.postingTimes(timed.slice(0, 2), "hour", now)) === null);
  check("CSV quotes text and defuses formulas", view.toCsv([['a,"b"', "=1+1", 5]]) === '\uFEFF"a,""b""",\'=1+1,5');
  check("numbers as typed", parseAmount("10,000") === 10000 && parseAmount("2,5") === 2.5 && parseAmount("12K") === 12000 && parseAmount("1.5m") === 1.5e6 && parseAmount("") === 0 && parseAmount("lots") === null);
  client.close();
}

main()
  .catch((e) => { console.error(e); failures++; })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows file lock */ }
    console.log(failures ? `\n✗ ${failures} check(s) failed` : "\n✓ all analytics checks passed");
    process.exit(failures ? 1 : 0);
  });
