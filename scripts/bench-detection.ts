/**
 * Clip-finding benchmark: does the scanner find the moments viewers actually
 * clipped? Viewer-made clips tell us where (some of) a VOD's real highlights
 * are, so for a VOD with several popular clips we scan it and score how many
 * of those clipped moments land in our top picks.
 *
 *   npm run bench:detection -- <channel> [<channel> ...] [--kick] [--vods 2] [--count 10] [--ai] [--label name]
 *
 *   --kick       channels are Kick slugs (default: Twitch logins)
 *   --vods N     VODs per channel (the ones with the most clips)    default 2
 *   --count N    moments asked of the scanner                        default 10
 *   --ai         keep the AI reaction check (needs keys; slow, costs) default off
 *   --label X    save the run as .bench-cache/runs/X.json to compare later
 *   --clip-split Twitch: the scanner normally gets no viewer clips here (they're
 *                the answer key). With this it gets every other clip (by time)
 *                and is scored only on the rest — does knowing some clipped
 *                moments help find the others?
 *   --clip-split-control  same split answer key, but no clips given (the
 *                baseline to compare --clip-split against)
 *   --keywords "a,b"  benchmark a keyword hunt: the scan gets these keywords,
 *                and only clips whose TITLE matches them count as truth
 *                ("BIG WIN" for "win") — what the user asked to find. Pair
 *                with --ai for the transcript check (otherwise chat-only).
 *
 * Where a clip sits in its VOD:
 *   Twitch  the clip's own VOD offset.
 *   Kick    clips have no VOD offset, so it's derived: a clip captures the
 *           seconds just before it was made, so offset ≈ created_at − VOD
 *           start − clip length, matched to the VOD whose time span holds it.
 *           (A clip cut from the VOD later would mis-place — rare, and the
 *           slack below absorbs small drift.)
 *
 * Chat and audio are cached in .bench-cache/, so re-running after a scoring
 * change only costs the (new) fetches — tune, re-run, compare.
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
const channels = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--vods", "--count", "--label", "--keywords"].includes(argv[i - 1])));
const KICK = flag("kick");
const CLIP_CONTROL = flag("clip-split-control");
const CLIP_SPLIT = flag("clip-split") || CLIP_CONTROL;
const VODS_PER_CHANNEL = Number(opt("vods", "2"));
const COUNT = Number(opt("count", "10"));
const LABEL = opt("label", "");
const KEYWORDS = opt("keywords", "").split(",").map((k) => k.trim()).filter(Boolean);
// Keyword-titled clips are rarer: two in a VOD is enough to score it.
const MIN_CLIPS = KEYWORDS.length ? 2 : 3;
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

/** A viewer clip, placed in its VOD. */
type Clip = { offset: number; duration: number; views: number; title: string };
/** A VOD to scan, with its clips and a scan function. */
type Case = { channel: string; vodId: string; durationSec: number; clips: Clip[]; scan: () => Promise<ScanOut> };
type ScanOut = { ok: true; moments: { t: number; reactionConfirmed?: boolean; reactionKind?: string; reactionIntensity?: number }[] } | { ok: false; error: string };
type VodResult = {
  login: string; vodId: string; durationSec: number; clips: number;
  recall: number; wRecall: number; precision: number; hit3: boolean;
  picks: { t: number; hit: boolean; reaction?: string; intensity?: number; confirmed?: boolean }[];
  missed: { offset: number; views: number; title: string }[];
};

/** Disk-backed cache for one VOD's chat samples (offset → sample). */
async function chatCache<T>(file: string, keep: (v: T) => boolean) {
  const m = (await readJson<Record<string, T>>(file)) ?? {};
  for (const k of Object.keys(m)) if (!keep(m[k])) delete m[k];
  return {
    has: (o: number) => String(o) in m,
    get: (o: number) => m[String(o)] ?? null,
    set: (o: number, v: T) => { m[String(o)] = v; },
    save: () => writeFile(file, JSON.stringify(m)),
  };
}

async function cachedAudio<T>(file: string, scan: () => Promise<T>): Promise<T> {
  if (existsSync(file)) return (await readJson<T>(file)) as T;
  const t0 = Date.now();
  const res = await scan();
  console.log(`    audio scan ${((Date.now() - t0) / 1000).toFixed(0)}s${res ? "" : " (failed)"}`);
  await writeFile(file, JSON.stringify(res));
  return res;
}

let titleMatches: (title: string) => boolean = () => true;
const topVods = <T extends Clip>(raw: Map<string, T[]>) =>
  [...raw.entries()].map(([k, cs]) => [k, cs.filter((c) => titleMatches(c.title))] as [string, T[]]).filter(([, cs]) => cs.length >= MIN_CLIPS).sort((a, b) => b[1].length - a[1].length).slice(0, VODS_PER_CHANNEL);

async function twitchCases(login: string): Promise<Case[]> {
  const { getTopClips, getVodMeta, getChatPages } = await import("../src/lib/twitch-gql");
  const { scanVodAudioEnergy } = await import("../src/lib/audio-signal");
  const { scanTwitchVodHighlights } = await import("../src/lib/twitch-highlights");
  type Page = NonNullable<Awaited<ReturnType<typeof getChatPages>>[number]>;

  const top = await getTopClips(login, 30, 100);
  if (!top) { console.log(`\n${login}: channel not found`); return []; }
  const byVod = new Map<string, Clip[]>();
  for (const c of top.clips) {
    if (!c.vod_id || c.vod_offset == null) continue;
    byVod.set(c.vod_id, [...(byVod.get(c.vod_id) ?? []), { offset: c.vod_offset, duration: c.duration, views: c.view_count, title: c.title }]);
  }
  const cases: Case[] = [];
  const vodList = CLIP_SPLIT
    ? [...byVod.entries()].filter(([, cs]) => cs.length >= 2 * MIN_CLIPS).sort((a, b) => b[1].length - a[1].length).slice(0, VODS_PER_CHANNEL)
    : topVods(byVod);
  for (const [vid, all] of vodList) {
    const byTime = [...all].sort((a, b) => a.offset - b.offset);
    const given = CLIP_SPLIT && !CLIP_CONTROL ? byTime.filter((_, i) => i % 2 === 0) : [];
    const clips = CLIP_SPLIT ? byTime.filter((_, i) => i % 2 === 1) : all;
    const meta = await getVodMeta(vid);
    const dur = meta?.lengthSeconds ?? 0;
    if (!dur) { console.log(`\n${login} ${vid}: VOD unavailable`); continue; }
    cases.push({
      channel: login, vodId: vid, durationSec: dur, clips,
      scan: async () => {
        // Empty pages are never stored: before throttle detection existed,
        // throttled fetches were cached as [] — drop them so they're refetched.
        const cache = await chatCache<Page>(path.join(CACHE, "chat", `${vid}.json`), (v) => !!v?.length);
        const chatPages = async (v: string, offsets: number[]) => {
          const missing = offsets.filter((o) => !cache.has(o));
          if (missing.length) {
            const got = await getChatPages(v, missing);
            missing.forEach((o, i) => { if (got[i]) cache.set(o, got[i]!); });
            await cache.save();
          }
          return offsets.map((o) => cache.get(o));
        };
        const audio = (v: string, d: number, o: { startSec?: number }) =>
          cachedAudio(path.join(CACHE, "audio", `${v}-${Math.round(d)}-${o.startSec ?? 0}.json`), () => scanVodAudioEnergy("twitch", v, d, o));
        const viewerClips = async () => given.map((c) => ({ offset: c.offset, duration: c.duration, views: c.views }));
        return scanTwitchVodHighlights(vid, dur, COUNT, KEYWORDS, undefined, { chatPages, audio, viewerClips });
      },
    });
  }
  return cases;
}

async function kickCases(slug: string): Promise<Case[]> {
  const { getKickVods, getKickTopClips, kickGet } = await import("../src/lib/kick");
  const { scanVodAudioEnergy } = await import("../src/lib/audio-signal");
  const { scanKickVodHighlights } = await import("../src/lib/kick-highlights");
  type WindowMsg = { text: string; author?: string };

  const [vodsRes, clipsRes] = await Promise.all([getKickVods(slug), getKickTopClips(slug, 7, 100)]);
  if (!vodsRes || !clipsRes) { console.log(`\n${slug}: channel not found`); return []; }
  const vods = vodsRes.vods.filter((v) => !v.recording && v.durationSec > 0);
  const byVod = new Map<string, Clip[]>();
  for (const c of clipsRes.clips) {
    const created = Date.parse(c.created_at);
    for (const v of vods) {
      const offset = (created - Date.parse(v.startTime)) / 1000 - c.duration;
      if (offset >= 0 && offset + c.duration <= v.durationSec) {
        byVod.set(v.uuid, [...(byVod.get(v.uuid) ?? []), { offset: Math.round(offset), duration: c.duration, views: c.view_count, title: c.title }]);
        break;
      }
    }
  }
  return topVods(byVod).map(([uuid, clips]) => {
    const v = vods.find((x) => x.uuid === uuid)!;
    const startMs = Date.parse(v.startTime);
    const iso = (o: number) => new Date(startMs + o * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    return {
      channel: slug, vodId: uuid, durationSec: v.durationSec, clips,
      scan: async () => {
        // Kick windows can be genuinely empty (quiet 5s) — those are kept.
        const cache = await chatCache<WindowMsg[]>(path.join(CACHE, "chat", `kick-${uuid}.json`), (x) => Array.isArray(x));
        let dirty = 0;
        const chatWindow = async (o: number) => {
          if (cache.has(o)) return cache.get(o);
          const res = await kickGet(`v2/channels/${vodsRes.channel.id}/messages?start_time=${encodeURIComponent(iso(o))}`);
          if (!res.ok) return null;
          const msgs = (((res.data as { data?: { messages?: { content?: string; type?: string; sender?: { username?: string } }[] } }).data?.messages) ?? [])
            .filter((m) => m.type === "message" && typeof m.content === "string")
            .map((m) => ({ text: m.content as string, author: m.sender?.username || undefined }));
          cache.set(o, msgs);
          if (++dirty % 50 === 0) await cache.save();
          return msgs;
        };
        const audio = (r: string, d: number) =>
          cachedAudio(path.join(CACHE, "audio", `kick-${r}-${Math.round(d)}-0.json`), () => scanVodAudioEnergy("kick", r, d));
        try {
          return await scanKickVodHighlights(
            { channelId: vodsRes.channel.id, startTime: v.startTime, durationSec: v.durationSec, count: COUNT, vodRef: uuid, keywords: KEYWORDS },
            { chatWindow, audio },
          );
        } finally {
          await cache.save();
        }
      },
    };
  });
}

async function main() {
  if (channels.length === 0) {
    console.error("usage: npm run bench:detection -- <channel> [...] [--kick] [--vods 2] [--count 10] [--ai] [--label name]");
    process.exit(1);
  }
  await mkdir(path.join(CACHE, "chat"), { recursive: true });
  await mkdir(path.join(CACHE, "audio"), { recursive: true });
  await mkdir(path.join(CACHE, "runs"), { recursive: true });
  if (KEYWORDS.length) {
    const { matchesKeywordList } = await import("../src/lib/keyword-match");
    titleMatches = (title) => matchesKeywordList(title, KEYWORDS);
    console.log(`keyword hunt: ${KEYWORDS.join(", ")} — truth = clips titled with them`);
  }

  const results: VodResult[] = [];
  for (const ch of channels) {
    const cases = await (KICK ? kickCases(ch) : twitchCases(ch));
    if (cases.length === 0) { console.log(`\n${ch}: no VOD with ${MIN_CLIPS}+ placeable clips`); continue; }
    for (const c of cases) {
      console.log(`\n${ch} · VOD ${c.vodId} · ${(c.durationSec / 3600).toFixed(1)}h · ${c.clips.length} viewer clips`);
      const t0 = Date.now();
      const r = await c.scan();
      if (!r.ok) { console.log(`    scan failed: ${r.error}`); continue; }
      console.log(`    scanned in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

      const inClip = (t: number, k: Clip) => t >= k.offset - SLACK_BEFORE && t <= k.offset + k.duration + SLACK_AFTER;
      const truth = [...c.clips].sort((a, b) => b.views - a.views).slice(0, 10);
      const found = truth.filter((k) => r.moments.some((m) => inClip(m.t, k)));
      const picks = r.moments.map((m) => ({
        t: m.t, hit: c.clips.some((k) => inClip(m.t, k)),
        ...(m.reactionKind ? { reaction: m.reactionKind, intensity: m.reactionIntensity, confirmed: m.reactionConfirmed } : {}),
      }));
      const views = truth.reduce((s, k) => s + k.views, 0) || 1;
      const res: VodResult = {
        login: c.channel, vodId: c.vodId, durationSec: c.durationSec, clips: c.clips.length,
        recall: found.length / truth.length,
        wRecall: found.reduce((s, k) => s + k.views, 0) / views,
        precision: picks.length ? picks.filter((p) => p.hit).length / picks.length : 0,
        hit3: picks.slice(0, 3).some((p) => p.hit),
        picks,
        missed: truth.filter((k) => !found.includes(k)).map((k) => ({ offset: k.offset, views: k.views, title: k.title })),
      };
      results.push(res);
      console.log(`    recall ${pct(res.recall)}  wRecall ${pct(res.wRecall)}  precision ${pct(res.precision)}  hit@3 ${res.hit3 ? "yes" : "no"}`);
      console.log(`    picks:  ${picks.map((p) => `${hms(p.t)}${p.hit ? "✓" : ""}`).join("  ")}`);
      if (res.missed.length) console.log(`    missed: ${res.missed.slice(0, 5).map((k) => `${hms(k.offset)} (${k.views} views)`).join("  ")}`);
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
    await writeFile(file, JSON.stringify({ label: LABEL, platform: KICK ? "kick" : "twitch", keywords: KEYWORDS, clipSplit: CLIP_SPLIT, at: new Date().toISOString(), count: COUNT, summary, results }, null, 2));
    console.log(`saved ${file}`);
  }
}

function pct(x: number) { return `${Math.round(x * 100)}%`; }
function hms(sec: number) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

main().catch((err) => { console.error(err); process.exit(1); });
