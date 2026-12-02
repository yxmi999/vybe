/**
 * Clip-finding benchmark: does the scanner find the moments viewers actually
 * clipped? Twitch's viewer-made clips carry their VOD offset, so for a VOD with
 * several popular clips we know (some of) its real highlights. We scan the VOD
 * and score how many of those clipped moments land in our top picks.
 *
 *   npm run bench:detection -- <login> [<login> ...] [--vods 2] [--count 10] [--ai] [--label name]
 *
 *   --vods N     VODs per channel (the ones with the most clips)    default 2
 *   --count N    moments asked of the scanner                        default 10
 *   --ai         keep the AI reaction check (needs keys; slow, costs) default off
 *   --label X    save the run as .bench-cache/runs/X.json to compare later
 *
 * Chat pages and audio scans are cached in .bench-cache/, so re-running after a
 * scoring change only costs the (new) fetches — tune, re-run, compare.
 *
 * Metrics (higher is better):
 *   recall      share of the VOD's top-viewed clips (≤10) that a pick landed on
 *   wRecall     same, weighted by clip views — finding the 1M-view moment matters most
 *   precision   share of our picks that landed on ANY viewer clip of that VOD
 *                (a lower bound: viewers don't clip every good moment)
 *   hit@3       did one of our top 3 picks land on a viewer clip?
 */
import { mkdir, readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";
import path from "path";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string, def: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const logins = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--vods", "--count", "--label"].includes(argv[i - 1])));
const VODS_PER_CHANNEL = Number(opt("vods", "2"));
const COUNT = Number(opt("count", "10"));
const LABEL = opt("label", "");
const MIN_CLIPS = 3;
// A pick "lands on" a clip when it falls inside the clip, with slack: chat
// reacts a few seconds after the event, and clippers trim loosely.
const SLACK_BEFORE = 20;
const SLACK_AFTER = 25;

if (!flag("ai")) {
  for (const k of ["GROQ_API_KEY", "GROQ_API_KEYS", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEYS"]) delete process.env[k];
}

const CACHE = path.join(process.cwd(), ".bench-cache");

async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return null; }
}

type Clip = { view_count: number; vod_offset: number | null; vod_id: string | null; duration: number; title: string };
type Moment = { t: number; score: number; audioSpike?: boolean };
type VodResult = {
  login: string; vodId: string; durationSec: number; clips: number;
  recall: number; wRecall: number; precision: number; hit3: boolean;
  picks: { t: number; hit: boolean }[];
  missed: { offset: number; views: number; title: string }[];
};

async function main() {
  if (logins.length === 0) {
    console.error("usage: npm run bench:detection -- <twitch login> [...] [--vods 2] [--count 10] [--ai] [--label name]");
    process.exit(1);
  }
  const { getTopClips, getVodMeta, getChatPages } = await import("../src/lib/twitch-gql");
  const { scanVodAudioEnergy } = await import("../src/lib/audio-signal");
  const { scanTwitchVodHighlights } = await import("../src/lib/twitch-highlights");
  type ChatSample = Awaited<ReturnType<typeof getChatPages>>[number];

  await mkdir(path.join(CACHE, "chat"), { recursive: true });
  await mkdir(path.join(CACHE, "audio"), { recursive: true });
  await mkdir(path.join(CACHE, "runs"), { recursive: true });

  // Per-VOD chat cache: offset → page. Only successful pages are stored.
  const chatMem = new Map<string, Record<string, ChatSample>>();
  async function chatFor(vid: string) {
    let m = chatMem.get(vid);
    if (!m) {
      m = (await readJson<Record<string, ChatSample>>(path.join(CACHE, "chat", `${vid}.json`))) ?? {};
      // Empty pages cached before throttle detection existed were throttled
      // fetches, not quiet chat — drop them so they're fetched again.
      for (const k of Object.keys(m)) if (!m[k]?.length) delete m[k];
      chatMem.set(vid, m);
    }
    return m;
  }
  const cachedChatPages = async (vid: string, offsets: number[]) => {
    const m = await chatFor(vid);
    const missing = offsets.filter((o) => !(String(o) in m));
    if (missing.length) {
      const got = await getChatPages(vid, missing);
      missing.forEach((o, i) => { if (got[i]) m[String(o)] = got[i]; });
      await writeFile(path.join(CACHE, "chat", `${vid}.json`), JSON.stringify(m));
    }
    return offsets.map((o) => m[String(o)] ?? null);
  };
  const cachedAudio = async (vid: string, dur: number, o: { startSec?: number }) => {
    const file = path.join(CACHE, "audio", `${vid}-${Math.round(dur)}-${o.startSec ?? 0}.json`);
    if (existsSync(file)) return readJson<Awaited<ReturnType<typeof scanVodAudioEnergy>>>(file);
    const t0 = Date.now();
    const scan = await scanVodAudioEnergy("twitch", vid, dur, o);
    console.log(`    audio scan ${((Date.now() - t0) / 1000).toFixed(0)}s${scan ? "" : " (failed)"}`);
    await writeFile(file, JSON.stringify(scan));
    return scan;
  };

  const results: VodResult[] = [];
  for (const login of logins) {
    const top = await getTopClips(login, 30, 100);
    if (!top) { console.log(`\n${login}: channel not found`); continue; }
    const byVod = new Map<string, Clip[]>();
    for (const c of top.clips as Clip[]) {
      if (!c.vod_id || c.vod_offset == null) continue;
      byVod.set(c.vod_id, [...(byVod.get(c.vod_id) ?? []), c]);
    }
    const vods = [...byVod.entries()].filter(([, cs]) => cs.length >= MIN_CLIPS)
      .sort((a, b) => b[1].length - a[1].length).slice(0, VODS_PER_CHANNEL);
    if (vods.length === 0) { console.log(`\n${login}: no VOD with ${MIN_CLIPS}+ clips in the last 30 days`); continue; }

    for (const [vid, clips] of vods) {
      const meta = await getVodMeta(vid);
      const dur = meta?.lengthSeconds ?? 0;
      if (!dur) { console.log(`\n${login} ${vid}: VOD unavailable`); continue; }
      console.log(`\n${login} · VOD ${vid} · ${(dur / 3600).toFixed(1)}h · ${clips.length} viewer clips`);
      const t0 = Date.now();
      const r = await scanTwitchVodHighlights(vid, dur, COUNT, [], undefined, { chatPages: cachedChatPages, audio: cachedAudio });
      if (!r.ok) { console.log(`    scan failed: ${r.error}`); continue; }
      console.log(`    scanned in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

      const inClip = (t: number, c: Clip) => t >= c.vod_offset! - SLACK_BEFORE && t <= c.vod_offset! + c.duration + SLACK_AFTER;
      const truth = [...clips].sort((a, b) => b.view_count - a.view_count).slice(0, 10);
      const moments = r.moments as Moment[];
      const found = truth.filter((c) => moments.some((m) => inClip(m.t, c)));
      const picks = moments.map((m) => ({ t: m.t, hit: clips.some((c) => inClip(m.t, c)) }));
      const views = truth.reduce((s, c) => s + c.view_count, 0) || 1;
      const res: VodResult = {
        login, vodId: vid, durationSec: dur, clips: clips.length,
        recall: found.length / truth.length,
        wRecall: found.reduce((s, c) => s + c.view_count, 0) / views,
        precision: picks.length ? picks.filter((p) => p.hit).length / picks.length : 0,
        hit3: picks.slice(0, 3).some((p) => p.hit),
        picks,
        missed: truth.filter((c) => !found.includes(c)).map((c) => ({ offset: c.vod_offset!, views: c.view_count, title: c.title })),
      };
      results.push(res);
      console.log(`    recall ${pct(res.recall)}  wRecall ${pct(res.wRecall)}  precision ${pct(res.precision)}  hit@3 ${res.hit3 ? "yes" : "no"}`);
      console.log(`    picks:  ${picks.map((p) => `${hms(p.t)}${p.hit ? "✓" : ""}`).join("  ")}`);
      if (res.missed.length) console.log(`    missed: ${res.missed.slice(0, 5).map((c) => `${hms(c.offset)} (${c.views} views)`).join("  ")}`);
    }
  }

  if (results.length === 0) { console.log("\nNo VODs scored."); return; }
  const avg = (f: (r: VodResult) => number) => results.reduce((s, r) => s + f(r), 0) / results.length;
  const summary = {
    vods: results.length,
    recall: avg((r) => r.recall), wRecall: avg((r) => r.wRecall),
    precision: avg((r) => r.precision), hit3: avg((r) => (r.hit3 ? 1 : 0)),
  };
  console.log(`\n── ${results.length} VODs ──  recall ${pct(summary.recall)}  wRecall ${pct(summary.wRecall)}  precision ${pct(summary.precision)}  hit@3 ${pct(summary.hit3)}`);

  if (LABEL) {
    const file = path.join(CACHE, "runs", `${LABEL}.json`);
    await writeFile(file, JSON.stringify({ label: LABEL, at: new Date().toISOString(), count: COUNT, summary, results }, null, 2));
    console.log(`saved ${file}`);
  }
}

function pct(x: number) { return `${Math.round(x * 100)}%`; }
function hms(sec: number) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

main().catch((err) => { console.error(err); process.exit(1); });
