/**
 * Auto-Pilot engine checks, with Twitch, Kick and rendering faked and a
 * throwaway database:   npm run test:auto-pilot
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dir = mkdtempSync(join(tmpdir(), "vybe-ap-"));
process.env.VYBE_DATA_DIR = dir;
process.env.TURSO_DATABASE_URL = "";
process.env.TURSO_AUTH_TOKEN = "";

let failures = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
}

const H = 3_600_000;
const ago = (h: number) => new Date(Date.now() - h * H).toISOString();
type Vod = { uuid: string; title: string; startTime: string; durationSec: number; recording: boolean; views: number; thumbnail: string };
const vod = (uuid: string, startedHoursAgo: number, hours: number, recording = false): Vod =>
  ({ uuid, title: `Stream ${uuid}`, startTime: ago(startedHoursAgo), durationSec: hours * 3600, recording, views: 0, thumbnail: "" });

async function main() {
  const { migrate } = await import("../src/lib/migrate");
  const { client, db } = await import("../src/lib/db");
  const { autoPilots, posts } = await import("../src/lib/schema");
  const { eq } = await import("drizzle-orm");
  const ap = await import("../src/lib/auto-pilot");
  await migrate();

  // A database from before this release, reached by the cron before any page.
  for (const c of ap.AUTO_PILOT_COLUMNS) await client.execute(`ALTER TABLE auto_pilots DROP COLUMN ${c.split(" ")[0]}`);
  await ap.ensureAutoPilotColumns();
  check("missing columns are added on first use", Array.isArray(await db.select().from(autoPilots)));

  await client.execute("INSERT INTO users (id, email, name, password_hash, plan) VALUES (1,'a@example.com','a','x','pro')");
  await client.execute("INSERT INTO accounts (id, user_id, platform, username, access_token, is_active) VALUES (1,1,'youtube','yt','x',1),(2,1,'instagram','ig','x',0)");

  // ── Fakes ──
  let vods: Vod[] = [];
  let scanResult: unknown = null;
  let renderFails = false;
  let slowRender = 0;
  let autoPost = true;
  const made: { vodId: string; t: number; releaseAt: string }[] = [];
  const scans: string[] = [];
  const good = (times: number[]) => ({
    ok: true, baselineMsgsPer5: 2, scanned: 50,
    moments: times.map((t, i) => ({ rank: i + 1, t, score: 100 - i, msgsPer5: 20, sampleMessages: [] })),
  });
  const channel = { id: 1, login: "xqc", slug: "xqc", displayName: "xQc", avatar: "", live: false };
  Object.assign(ap.engine, {
    getArchiveVods: async () => ({ channel, vods }),
    getKickVods: async () => ({ channel: { ...channel, live: vods.some((v) => v.recording) }, vods }),
    scanTwitchVodHighlights: async (id: string) => { scans.push(id); return scanResult; },
    scanKickVodHighlights: async (o: { vodRef: string }) => { scans.push(o.vodRef); return scanResult; },
    produceClip: async (ctx: { pilot: { id: number } }, job: { vodId: string; moment: { t: number }; releaseAt: string; extraMeta?: object }) => {
      if (slowRender) await new Promise((r) => setTimeout(r, slowRender));
      if (renderFails) throw new Error("render crashed");
      made.push({ vodId: job.vodId, t: job.moment.t, releaseAt: job.releaseAt });
      const [row] = await db.insert(posts).values({
        accountId: 1, platform: "youtube", content: "c", scheduledAt: autoPost ? job.releaseAt : new Date().toISOString(),
        status: autoPost ? "scheduled" : "draft",
        metadata: JSON.stringify({ source: "autopilot", autoPilotId: ctx.pilot.id, vodId: job.vodId, moment: job.moment.t, ...job.extraMeta }),
      }).returning({ id: posts.id });
      return { postId: row.id, url: "", ai: null, autoPost };
    },
  });

  const get = async (id: number) => (await db.select().from(autoPilots).where(eq(autoPilots.id, id)))[0];
  async function pilot(over: Partial<typeof autoPilots.$inferInsert> = {}) {
    await db.delete(posts); await db.delete(autoPilots);
    made.length = 0; scans.length = 0; renderFails = false; slowRender = 0; autoPost = true;
    scanResult = good([1000, 2000, 3000]);
    const [p] = await db.insert(autoPilots).values({
      userId: 1, platform: "twitch", channel: "xqc", targetAccountId: 1, cadence: "daily", postTimes: '["18:00"]', timezone: "UTC",
      clipsPerRun: 3, autoPost: true, ...over,
    }).returning();
    return p.id;
  }
  const run = async (id: number, opts = {}) => ap.runOneAutoPilot(await get(id), opts);
  const minutesTo = (iso: string | null) => (Date.parse(iso ?? "") - Date.now()) / 60_000;

  // ── A stream that was live at check time is clipped once it ends ──
  for (const platform of ["twitch", "kick"]) {
    const id = await pilot({ platform, lastVodId: "old", lastVodAt: ago(40), lastRunAt: ago(24) });
    vods = [vod("today", 3, 3, true), vod("old", 40, 4)];
    const r1 = await run(id);
    const p1 = await get(id);
    check(`${platform}: live stream waits, checked again within the hour`, r1.produced === 0 && minutesTo(p1.nextRunAt) <= 60.1 && /once it ends/.test(p1.lastResult ?? ""), p1);
    vods = [vod("today", 5, 4), vod("old", 40, 4)];
    const r2 = await run(id);
    check(`${platform}: …and is clipped after it ends`, r2.produced === 3 && r2.vodId === "today", r2);
    const r3 = await run(id);
    check(`${platform}: …but only once`, r3.produced === 0 && made.length === 3, r3);
  }

  // ── Pilots saved before last_vod_at existed ──
  {
    const id = await pilot({ lastVodId: "old", lastRunAt: ago(2) });
    vods = [vod("today", 5, 4), vod("old", 40, 4)];
    check("older pilot: stream that was live at its last run is clipped", (await run(id)).vodId === "today");
    const id2 = await pilot({ lastVodId: "expired", lastRunAt: ago(2) });
    vods = [vod("today", 5, 4), vod("ancient", 200, 4)];
    check("older pilot, last VOD expired: recent stream only", (await run(id2)).vodId === "today");
    check("…and the ancient one stays untouched", (await run(id2)).produced === 0);
  }

  // ── First run, restarts, short streams ──
  {
    const id = await pilot();
    vods = [vod("tiny", 1, 0.05), vod("b", 5, 3), vod("a", 60, 3)];
    check("first run takes the newest full stream, not a 3-minute one", (await run(id)).vodId === "b");
    check("…and doesn't go back to older ones", (await run(id)).produced === 0);
    const id2 = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    vods = [vod("part2", 5, 2), vod("part1", 10, 4), vod("old", 48, 3)];
    const r1 = await run(id2);
    check("restarted stream: first part first, second soon after", r1.vodId === "part1" && minutesTo((await get(id2)).nextRunAt) < 11, r1);
    check("restarted stream: then the second part", (await run(id2)).vodId === "part2");
  }

  // ── Failures retry, then move on ──
  {
    const id = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    vods = [vod("x", 6, 4), vod("old", 48, 3)];
    renderFails = true;
    await run(id);
    let p = await get(id);
    check("render failure: stream kept, retried in 30 min", p.lastVodId === "old" && p.failCount === 1 && Math.round(minutesTo(p.nextRunAt)) === 30, p);
    await run(id);
    p = await get(id);
    check("second failure: retried within 2 hours", p.failCount === 2 && minutesTo(p.nextRunAt) < 121, p);
    await run(id);
    p = await get(id);
    check("third failure: skipped, with a reason", p.lastVodId === "x" && p.failCount === 0 && /Skipped it after 3 tries/.test(p.lastError ?? ""), p);

    const id2 = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    scanResult = { ok: false, status: 502, error: "Chat replay isn't available." };
    await run(id2);
    check("chat outage: stream kept", (await get(id2)).lastVodId === "old");
    scanResult = good([1000]);
    check("…and clipped when chat is back", (await run(id2)).produced === 1 && (await get(id2)).lastError === null);

    const id3 = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    const real = ap.engine.getArchiveVods;
    ap.engine.getArchiveVods = async () => { throw new Error("Twitch is down"); };
    await run(id3);
    ap.engine.getArchiveVods = real;
    check("Twitch outage: doesn't cost the stream", (await run(id3)).vodId === "x");
  }

  // ── Out of time: the rest follows, without repeats or extras ──
  {
    const id = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    vods = [vod("x", 6, 4), vod("old", 48, 3)];
    slowRender = 60;
    const r1 = await run(id, { deadline: Date.now() + 40 });
    let p = await get(id);
    check("timed-out run keeps the stream open", r1.produced >= 1 && r1.produced < 3 && p.lastVodId === "old" && minutesTo(p.nextRunAt) < 11, { r1, p });
    slowRender = 0;
    await run(id);
    p = await get(id);
    check("follow-up makes exactly the missing clips", made.map((m) => m.t).sort().join() === "1000,2000,3000" && p.lastVodId === "x", made);
  }

  // ── Post times ──
  {
    const id = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    vods = [vod("x", 6, 4), vod("old", 48, 3)];
    await run(id);
    vods = [vod("y", 1, 0.9), ...vods];
    await run(id);
    const times = made.map((m) => m.releaseAt);
    check("clips of two streams never share a post time", times.length === 6 && new Set(times).size === 6 && times.every((t) => t.includes("T18:00")), times);

    const from = new Date("2026-01-05T10:00:00Z");
    const s = ap.slotsForClips(from, 9, ["18:00"], "UTC");
    check("a full week spills to an hour later, not weeks out", s.length === 9 && Date.parse(s[8]) - from.getTime() < 8 * 24 * H && new Set(s).size === 9, s);
    check("post times are used earliest first", ap.slotsForClips(from, 2, ["21:00", "18:00", "18:00"], "UTC").join().includes("T18:00:00.000Z,2026-01-05T21:00"));
    check("checks run ahead of the first post time", ap.nextScanAt(from, "daily", [], ["21:00", "18:00"], "UTC") === "2026-01-05T16:00:00.000Z");
    check("…on the picked days, in the user's timezone", ap.nextScanAt(from, "specific_days", [3], ["01:00"], "Europe/Paris") === "2026-01-06T22:00:00.000Z", ap.nextScanAt(from, "specific_days", [3], ["01:00"], "Europe/Paris"));

    const id2 = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    vods = [vod("x", 6, 4), vod("old", 48, 3)];
    autoPost = false;
    await run(id2);
    check("clips held for review don't use up post times", new Set(made.map((m) => m.releaseAt)).size === 1);
  }

  // ── Marathons ──
  {
    const id = await pilot({ lastVodId: "old", lastVodAt: ago(48) });
    vods = [vod("m", 10, 10, true), vod("old", 48, 3)];
    check("marathon is clipped while live", (await run(id)).produced === 3);
    scanResult = good([37000, 38000]);
    vods = [vod("m", 11, 11), vod("old", 48, 3)];
    check("…then its tail once it ends", (await run(id)).produced === 2);
    vods = [vod("n", 0.95, 0.9), ...vods];
    scanResult = good([500]);
    await run(id);
    scans.length = 0;
    await run(id);
    check("a finished marathon isn't clipped again later", scans.length === 0, scans);
  }

  // ── Guards ──
  {
    const id = await pilot({ targetAccountId: 2 });
    vods = [vod("x", 6, 4)];
    await run(id);
    check("no connected account: nothing scanned or made, and it says so", scans.length === 0 && /Reconnect/.test((await get(id)).lastError ?? ""));

    const id2 = await pilot({ runningSince: new Date().toISOString() });
    check("second run at the same time is refused", (await run(id2)).busy === true && made.length === 0);
    const id3 = await pilot({ runningSince: ago(1) });
    check("a run that was killed doesn't block forever", (await run(id3)).produced === 3 && (await get(id3)).runningSince === null);

    const id4 = await pilot();
    slowRender = 40;
    const p = run(id4);
    await new Promise((r) => setTimeout(r, 60));
    await db.update(autoPilots).set({ channel: "someone-else", lastVodId: null, nextRunAt: "2030-01-01T00:00:00.000Z" }).where(eq(autoPilots.id, id4));
    await p;
    check("channel changed mid-run: the old run doesn't overwrite it", (await get(id4)).lastVodId === null && (await get(id4)).nextRunAt!.startsWith("2030"));
  }

  // ── Live mode ──
  {
    const id = await pilot({ liveMode: true, liveVodId: "prev", liveOffset: 9000 });
    let dur = 3600;
    ap.engine.getLiveStatus = async () => ({
      live: true, startedAt: null,
      recordingVod: { uuid: "l", title: "Live", durationSec: dur, startTime: ago(1) },
      latestVod: { uuid: "l", durationSec: dur, recording: true },
    });
    scanResult = { ok: false, status: 502, error: "chat down" };
    await run(id);
    check("live: failed first scan starts near now, not at the last stream's offset", (await get(id)).liveOffset === 2400, (await get(id)).liveOffset);
    scanResult = good([3000]);
    renderFails = true;
    dur = 4000;
    await run(id);
    check("live: failed render keeps the window", (await get(id)).liveOffset === 2400);
    renderFails = false;
    await run(id);
    const p = await get(id);
    check("live: …and clips it on the next check", p.liveClips === 1 && p.liveOffset === 4000 - 75, p);
  }

  client.close();
}

main()
  .catch((e) => { console.error(e); failures++; })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows file lock */ }
    console.log(failures ? `\n✗ ${failures} check(s) failed` : "\n✓ all auto-pilot checks passed");
    process.exit(failures ? 1 : 0);
  });
