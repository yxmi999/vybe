// Auto-Pilot engine — the recurring orchestrator that turns a creator + a
// schedule into posted clips. It chains pieces that already exist:
//   discover newest VOD (twitch-gql / kick) → find best moments (twitch-/kick-highlights)
//   → cut each moment (vod-extract) → render with the saved template
//   (clip-render) → drop a post row (review draft or scheduled).
//
// Invoked by the cron route on a cadence, or for a single pilot via run-now.
// Every produced clip is plan-capped and ledgered so cost stays bounded.
import { db, client } from "./db";
import { autoPilots, accounts, posts, campaigns } from "./schema";
import { sanitizePilotTemplate, parsePilotTemplate, type PilotTemplate } from "./auto-pilot-template";
import { generateSubtitles } from "./subtitle-generation";
import { pickCaptionEmojis } from "./caption-emojis";
import type { Subtitle } from "./timeline";
import { detectFacecamInVideo, facecamAvailable } from "./facecam";
import { outputDims, fitSplitToFacecam, panelForGameplay, splitCropRect, splitSlots } from "./clip-filters";
import { eq, and, lt, lte, or, isNull, asc, inArray } from "drizzle-orm";
import { randomUUID } from "crypto";
import { parseTargets, fitCaption, VIDEO_PLATFORMS, MAX_TARGETS, clampOffset, type PostTarget } from "./post-targets";
import { getArchiveVods, getLiveStatus, getTopClips, parseTwitchLogin } from "./twitch-gql";
import { scanTwitchVodHighlights } from "./twitch-highlights";
import { lift } from "./chat-highlights";
import { extractTwitchVodSection, extractKickVodSection, extractKickClip, type VodSection } from "./vod-extract";
import { getKickVods, getKickTopClips, parseKickSlug } from "./kick";
import { scanKickVodHighlights } from "./kick-highlights";
import { renderClip, type RenderClipInput } from "./clip-render";
import { resolveStyle } from "./style-store";
import { buildStyledRender } from "./styled-render";
import { getUserPlan, checkAutoClipQuota, cappedClipsPerRun } from "./plan";
import { safeTimeZone, zonedParts, zonedTimeToUtc, weekdayOf } from "./timezone";
import { scoreClipVirality, viralityAvailable, type ViralityResult } from "./virality";
import type { AutoPilot, Account } from "./schema";

// How much of the stream around a detected peak each clip covers.
// Chat reacts to a moment several seconds AFTER it happens, so the cut starts
// well before the chat peak; the AI then trims dead setup off the front.
const SECTION_PAD_BEFORE = 25;   // seconds of build-up before the peak
const SECTION_LENGTH = 60;       // total clip length, seconds
// A single cron invocation has a 300s budget; cap work so one pilot can't hog it.
const MAX_CLIPS_PER_INVOCATION = 6;
// Auto-post floor: a moment must spike to at least this multiple of the VOD's
// normal chat rate to fire unattended. Below it, the clip still gets made but is
// routed to the review queue — this is what stops a quiet stream's "loudest"
// (but unremarkable) moment from being posted on its own.
const MIN_AUTOPOST_LIFT = 2.0;
// Second, independent auto-post gate: the AI watches the cut section (frames +
// audio) and scores its stand-alone short-form potential. Chat spikes prove the
// moment mattered to live viewers; this proves it survives being cut out of
// context. Clips below the floor still get made — they land in the review queue
// with the score attached. Skipped (fail-open) when AI isn't configured/reachable.
const MIN_AUTOPOST_AI_SCORE = 60;
// Hook-aware trimming: only act on AI hook-start suggestions of at least this
// many seconds (smaller ones are noise), and never trim a clip below this length.
const MIN_HOOK_TRIM = 1.5;
const MIN_CLIP_LENGTH = 20;
// Always keep this much after the chat peak (the reaction to the moment).
const PEAK_TAIL = 4;
// How long the AI hook text stays on screen at the start of a clip.
const HOOK_CAPTION_SEC = 3.5;

export type RunResult = {
  pilotId: number;
  produced: number;
  skipped?: string;     // reason if nothing was produced
  error?: string;
  vodId?: string;
  note?: string;        // plain-words outcome, also saved on the pilot
  busy?: boolean;       // another run of this pilot was already going
};

// ─── Scheduling helpers ──────────────────────────────────────────────────────

function parseJsonArray<T>(raw: string | null | undefined, fallback: T[]): T[] {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function eligibleDay(weekday: number, cadence: string, days: number[]): boolean {
  if (cadence === "daily") return true;
  return days.includes(weekday); // weekly / specific_days
}

// Post times ("18:00") and weekdays are the user's wall clock in `tz` — the
// server itself runs in UTC, so everything is converted via lib/timezone.

// Look for new streams this long before the day's first post time, so clips are
// cut and rendered by then. (Checking AT the post time meant the first free
// slot was always the next day's.) Generous because the cron fires late.
const SCAN_LEAD_MS = 120 * 60_000;
// A check this close ahead is already covered by the run that just happened.
const MIN_SCAN_GAP_MS = 30 * 60_000;

/** The user's post times, earliest first, without duplicates. */
function sortedTimes(postTimes: string[]): [number, number][] {
  const mins = (postTimes.length ? postTimes : ["12:00"]).map((t) => {
    const [h, m] = t.split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  });
  return [...new Set(mins)].sort((a, b) => a - b).map((v) => [Math.floor(v / 60), v % 60]);
}

/** Next datetime the engine should check this pilot's channel again. */
export function nextScanAt(from: Date, cadence: string, days: number[], postTimes: string[], tz = "UTC"): string {
  const zone = safeTimeZone(tz);
  const [h, m] = sortedTimes(postTimes)[0];
  const today = zonedParts(from, zone);
  for (let i = 0; i <= 14; i++) {
    const post = zonedTimeToUtc(today.year, today.month, today.day + i, h, m, zone);
    const local = zonedParts(post, zone);
    const scan = post.getTime() - SCAN_LEAD_MS;
    if (scan > from.getTime() + MIN_SCAN_GAP_MS && eligibleDay(weekdayOf(local.year, local.month, local.day), cadence, days)) {
      return new Date(scan).toISOString();
    }
  }
  return new Date(from.getTime() + 86_400_000).toISOString();
}

// How many days of post times to fill before going out between them instead.
const SLOT_DAYS = 7;

/**
 * Upcoming release slots for `count` clips: the next free post times in `tz`.
 * `isTaken` says a time already has a post. Once a week of post times is full,
 * extra clips go out on the hour(s) after them, so nothing piles onto one
 * minute and nothing waits for weeks.
 */
export function slotsForClips(
  from: Date, count: number, postTimes: string[], tz = "UTC", isTaken: (ms: number) => boolean = () => false,
): string[] {
  const zone = safeTimeZone(tz);
  const times = sortedTimes(postTimes);
  const today = zonedParts(from, zone);
  const used = new Set<number>();
  for (let extra = 0; extra < 24 && used.size < count; extra++) {
    for (let day = 0; day < SLOT_DAYS && used.size < count; day++) {
      for (const [h, m] of times) {
        if (used.size >= count) break;
        const ms = zonedTimeToUtc(today.year, today.month, today.day + day, h, m, zone).getTime() + extra * 3_600_000;
        if (ms > from.getTime() && !used.has(ms) && !isTaken(ms)) used.add(ms);
      }
    }
  }
  const out = [...used].sort((a, b) => a - b);
  while (out.length < count) out.push((out[out.length - 1] ?? from.getTime()) + 3_600_000);
  return out.map((ms) => new Date(ms).toISOString());
}

/** The next `count` post times with nothing else going out on those accounts. */
export async function freeSlots(
  pilot: Pick<AutoPilot, "postTimes" | "timezone">, targets: PostTarget[], count: number, from = new Date(),
): Promise<string[]> {
  const ids = targets.map((t) => t.accountId);
  const rows = ids.length
    ? await db.select({ accountId: posts.accountId, at: posts.scheduledAt }).from(posts)
        .where(and(inArray(posts.accountId, ids), inArray(posts.status, ["scheduled", "publishing"])))
    : [];
  const busy = rows.map((r) => ({ accountId: r.accountId, ms: Date.parse(r.at) }));
  const taken = (ms: number) => targets.some((t) =>
    busy.some((b) => b.accountId === t.accountId && Math.abs(b.ms - (ms + t.offsetMin * 60_000)) < 10 * 60_000));
  return slotsForClips(from, count, parseJsonArray<string>(pilot.postTimes, ["12:00"]), pilot.timezone ?? "UTC", taken);
}

/** When a reviewed clip goes out by default: right away for live clips, else the next free post time. */
export async function releaseTimeFor(pilot: AutoPilot, targets: PostTarget[]): Promise<string> {
  return pilot.liveMode ? new Date().toISOString() : (await freeSlots(pilot, targets, 1))[0];
}

// ─── Core: run one pilot ─────────────────────────────────────────────────────

// Live mode cadence: how often a live-mode pilot re-checks the channel, and
// how the in-progress VOD is consumed.
const LIVE_POLL_MS = 10 * 60_000;        // re-check every 10 min (live or not)
const LIVE_EDGE_MARGIN = 75;             // leave the newest 75s for next pass — a clip needs ~45s after its peak
const LIVE_MIN_WINDOW = 180;             // don't scan less than 3 min of new stream
const LIVE_MAX_WINDOW = 45 * 60;         // catch up at most 45 min per pass
const LIVE_FIRST_LOOKBACK = 20 * 60;     // joining mid-stream: start 20 min back, not from the top
const LIVE_MAX_CLIPS_PER_PASS = 2;       // spread a stream's clips across its length
const LIVE_RELEASE_DELAY_MS = 2 * 60_000; // auto-posted live clips go out ~immediately
// Scheduled mode on marathon / 24-7 streams: clip a still-live broadcast once
// it has run this long, and only when this much of it is new since last time.
const MARATHON_MIN_SEC = 6 * 3600;
const MARATHON_MIN_NEW_SEC = 30 * 60;

type PilotContext = {
  pilot: AutoPilot;
  tmpl: PilotTemplate;
  style: Awaited<ReturnType<typeof resolveStyle>>;
  /** Accounts each clip goes to, in order, with their delay after the release slot. */
  targets: { account: Account; offsetMin: number }[];
  channelName: string;
};

/** Streaming platforms a pilot can watch. */
export type PilotSource = "twitch" | "kick";

function sourceOf(pilot: AutoPilot): PilotSource {
  return pilot.platform === "kick" ? "kick" : "twitch";
}
/** "kick.com/xqc" / "twitch.tv/xqc" — the short channel link for credits. */
function channelLink(pilot: Pick<AutoPilot, "platform" | "channel">): string {
  return pilot.platform === "kick"
    ? `kick.com/${parseKickSlug(pilot.channel)}`
    : `twitch.tv/${parseTwitchLogin(pilot.channel)}`;
}

export type ClipJob = {
  vodId: string;
  vodTitle: string;
  moment: { t: number; msgsPer5: number; clipRequested?: boolean };
  confidence: number;      // 0-100
  momentLift: number;      // chat rate vs baseline
  standsOut: boolean;      // genuine spike or chat asked for a clip
  releaseAt: string;       // when to publish if auto-posted
  live?: boolean;          // produced from a live broadcast
  // A cut plan already made for this exact section (e.g. re-rendering a
  // draft after a render fix) — skips the AI call instead of re-spending quota.
  presetAi?: ViralityResult;
  extraMeta?: Record<string, unknown>; // source-specific post metadata (e.g. the Twitch clip)
  // A ready-made section instead of a VOD cut (Kick top clips are cut from
  // the clip itself): moment.t is then relative to the section's start.
  section?: { load: (peakOffset: number) => Promise<VodSection>; length: number };
};

export async function loadContext(pilot: AutoPilot, channelName: string): Promise<PilotContext> {
  // Re-validated on read too, so templates saved before validation existed
  // can't smuggle arbitrary render options in.
  const tmpl = parsePilotTemplate(pilot.template);
  // A copied/builtin editing style turns each clip into a full AI edit in that
  // style (hook trim, punch-ins, captions). A deleted style falls back to the
  // template's static look rather than failing the run.
  const style = tmpl.styleRef ? await resolveStyle(pilot.userId!, tmpl.styleRef) : null;
  const wanted = parseTargets(pilot.targets, pilot.targetAccountId);
  const rows = wanted.length
    ? await db.select().from(accounts).where(and(eq(accounts.userId, pilot.userId!), inArray(accounts.id, wanted.map((t) => t.accountId))))
    : [];
  // Disconnected accounts simply drop out; the rest still get the clip.
  const targets = wanted
    .map((t) => ({ account: rows.find((a) => a.id === t.accountId && a.isActive !== false), offsetMin: t.offsetMin }))
    .filter((t): t is { account: Account; offsetMin: number } => !!t.account);
  return { pilot, tmpl, style, targets, channelName };
}

/**
 * Cut → AI check → (style edit) → subtitles → render → post row, for one
 * moment. Shared by scheduled runs and live passes. Throws on failure; the
 * caller decides whether one bad moment sinks the run.
 */
export async function produceClip(ctx: PilotContext, job: ClipJob): Promise<{ postId: number; url: string; ai: ViralityResult | null; autoPost: boolean }> {
  const { pilot, tmpl, style, targets, channelName } = ctx;
  // A post without an account shows up nowhere, yet would still cost a clip.
  if (targets.length === 0) throw new Error(NO_ACCOUNT);
  const m = job.moment;
  const src = sourceOf(pilot);
  const start = job.section ? 0 : Math.max(0, m.t - SECTION_PAD_BEFORE);
  const secLen = job.section?.length ?? SECTION_LENGTH;
  const peakInSection = m.t - start;
  const section = job.section
    ? await job.section.load(peakInSection)
    : src === "kick"
      ? await extractKickVodSection(job.vodId, start, SECTION_LENGTH, { peakOffset: peakInSection })
      : await extractTwitchVodSection(job.vodId, start, SECTION_LENGTH, { peakOffset: peakInSection });
  const title = `${channelName} — ${job.vodTitle}`.slice(0, 90);

  // Silence-snapped in/out points (when detected) so the clip opens and
  // closes on a pause instead of mid-word; falls back to the full section.
  const baseStart = section.trimStart ?? 0;
  const baseEnd = section.trimEnd ?? secLen;

  // AI eye-check BEFORE the render (frames + audio of the raw section): it
  // gates auto-posting, and plans the cut — where the hook starts (dead setup
  // trimmed off the front), where the payoff ends (dead aftermath trimmed off
  // the back), a title for the post and hook text for the video. Fail-open:
  // an AI outage downgrades to the chat-only decision and the untrimmed cut.
  let ai: ViralityResult | null = job.presetAi ?? null;
  if (!ai && viralityAvailable()) {
    ai = await scoreClipVirality({
      videoUrl: section.videoUrl,
      clip: { title, platform: src, duration: baseEnd - baseStart, streamer: channelName },
      trimStart: baseStart,
      trimEnd: baseEnd,
      includeAudio: true,
      planCut: true,
      captionTone: tmpl.captionTone,
    }).catch((err) => {
      console.error(`[auto-pilot] pilot ${pilot.id} virality scoring failed:`, err instanceof Error ? err.message : err);
      return null;
    });
  }
  // With AI configured, a clip it couldn't watch (quota/outage) goes to the
  // review queue instead of auto-posting: unscored also means un-trimmed and
  // untitled, so it's exactly the clip that most needs a human look. Only a
  // setup with no AI at all keeps the chat-only decision.
  const aiPass = ai === null ? !viralityAvailable() : ai.score >= MIN_AUTOPOST_AI_SCORE;

  // Hook-aware start: open the clip where the AI heard/saw the hook begin,
  // but never cut into the build-up right before the chat peak and always
  // keep a viable clip length. Small suggestions (<1.5s) are noise — skip.
  let clipStart = baseStart;
  if (ai && ai.hookStartSec >= MIN_HOOK_TRIM) {
    clipStart = Math.max(baseStart, Math.min(
      baseStart + ai.hookStartSec,
      peakInSection - 5,
      baseEnd - MIN_CLIP_LENGTH,
    ));
  }
  const hookTrimSec = Math.round((clipStart - baseStart) * 10) / 10;
  // Payoff-aware end: stop once the reaction has landed. Chat reacts AFTER
  // the moment, so the peak itself plus a few seconds is always kept.
  let clipEnd = baseEnd;
  if (ai?.plan && baseStart + ai.plan.endSec < baseEnd - MIN_HOOK_TRIM) {
    clipEnd = Math.min(baseEnd, Math.max(baseStart + ai.plan.endSec, peakInSection + PEAK_TAIL, clipStart + MIN_CLIP_LENGTH));
  }
  const tailTrimSec = Math.round((baseEnd - clipEnd) * 10) / 10;

  // The saved template carries the look (aspect, captions, filters); the
  // source-specific bits (videoUrl, dimensions, trim) come from the cut.
  const { styleRef: _sr, subtitles: subCfg, campaignId: _c, autoFacecam, aiCaption = "hook", captionTone: _t, aiPostCaption, ...look } = tmpl;
  void _sr; void _c; void _t;
  // Auto facecam: find the webcam overlay in this clip (around the peak) and
  // frame screen 1 on it — follows the streamer if their layout changes —
  // and frame the gameplay screen clear of letterbox bars and the cam.
  // Fail-open: keeps the saved framing if detection misses or errors.
  let facecam: "found" | "full_camera" | "none" | null = null;
  if (look.cropFill === "split" && look.split && autoFacecam && facecamAvailable()) {
    // Hint for AI outages: the region the saved cam screen shows today —
    // pixel edge-snapping can confirm the overlay there without the AI.
    const hintOut = outputDims(look.cropAspect ?? "9:16", section.width, section.height);
    const hint = splitCropRect(look.split.panels[0], splitSlots(look.split)[0], hintOut.w, hintOut.h, section.width, section.height);
    const fc = await detectFacecamInVideo(section.videoUrl, Math.max(0, peakInSection), hint).catch((err) => {
      console.error(`[auto-pilot] pilot ${pilot.id} facecam detection failed:`, err instanceof Error ? err.message : err);
      return null;
    });
    if (fc) {
      const out = outputDims(look.cropAspect ?? "9:16", section.width, section.height);
      const layout = look.split.layout;
      facecam = fc.found ? "found" : fc.reason === "full_camera" ? "full_camera" : "none";
      if (fc.found) {
        // Cam screen sized to the cam's shape and framed on all of it; the
        // gameplay screen then framed for its (possibly new) slot size.
        const fitted = fitSplitToFacecam(look.split, fc.box, 0, out.w, out.h, section.width, section.height);
        look.split = {
          ...fitted,
          panels: fitted.panels.map((p, i) => (
            layout === "facecam" && i === 1 ? panelForGameplay(p, fc.content ?? null, fc.box, fitted, 1, out.w, out.h, section.width, section.height)
            : p)),
        };
      } else if (fc.reason === "full_camera") {
        // The whole frame is the camera (just chatting / IRL): a cam screen
        // over a "gameplay" screen would show the same picture twice, or a
        // random corner. One full-height crop is the right layout here.
        look.cropFill = "crop";
        look.split = undefined;
      }
    }
  }
  const isSplit = look.cropFill === "split" && !!look.split;
  let styled: Partial<RenderClipInput> = {};
  let editNotes: string[] | null = null;
  if (style) {
    const r = await buildStyledRender({
      videoUrl: section.videoUrl,
      clip: { title, platform: src, duration: secLen, streamer: channelName },
      trimStart: clipStart, trimEnd: clipEnd, style,
    });
    styled = r.fields;
    editNotes = r.notes;
  }
  // Split screen is an explicit layout choice — it wins over whatever
  // framing an AI style picked (moving crops/zooms don't apply to it).
  if (isSplit) {
    styled = {
      ...styled,
      cropAspect: look.cropAspect, cropFill: "split", split: look.split,
      cropKeys: [], zoom: 1, zoomKeys: [],
    };
  }

  // The style's planner may only tighten the AI-planned window, never widen
  // it back over trimmed dead air.
  const finalStart = Math.max(clipStart, Math.min(styled.trimStart ?? clipStart, clipEnd - MIN_CLIP_LENGTH));
  const finalEnd = Math.min(clipEnd, Math.max(styled.trimEnd ?? clipEnd, finalStart + MIN_CLIP_LENGTH));
  // The style's keyframes/effects are relative to ITS trim start; re-base
  // them if the clamp above moved the start.
  const drift = finalStart - (styled.trimStart ?? finalStart);
  if (drift !== 0) {
    const tl = (t: number) => Math.max(0, t - drift);
    if (styled.cropKeys) styled.cropKeys = styled.cropKeys.map((k) => ({ ...k, time: tl(k.time) }));
    if (styled.zoomKeys) styled.zoomKeys = styled.zoomKeys.map((k) => ({ ...k, time: tl(k.time) }));
    if (styled.effects) styled.effects = (styled.effects as { start: number; end: number }[]).map((x) => ({ ...x, start: tl(x.start), end: tl(x.end) }));
    if (styled.volumeKeys) styled.volumeKeys = (styled.volumeKeys as { time: number }[]).map((k) => ({ ...k, time: tl(k.time) }));
  }

  // Subtitles: the pilot's own caption settings are the user's explicit
  // choice for this schedule, so they win over a style's (an AI style with
  // captions only decides when the template has none). Fail-open: a
  // transcription hiccup ships the clip without subtitles.
  let subtitleFields: Partial<RenderClipInput> = {};
  if (subCfg?.enabled) {
    delete styled.subtitles;
    const subs = await templateSubtitles(section.videoUrl, finalStart, finalEnd, subCfg.language, subCfg.emoji && subCfg.style !== "classic")
      .catch((err) => {
        console.error(`[auto-pilot] pilot ${pilot.id} subtitles failed:`, err instanceof Error ? err.message : err);
        return [] as Subtitle[];
      });
    subtitleFields = subs.length > 0
      ? { subtitles: subs, subtitleStyle: subCfg.style, subtitleHighlight: subCfg.highlight, subtitleX: 50, subtitleY: subCfg.y, subtitleSize: subCfg.size }
      : { subtitles: [] };
  }

  // AI caption (when the template has no fixed caption of its own): the AI's
  // text for THIS clip, over the opening seconds ("hook", the default) or the
  // whole clip ("full"); "off" skips it. Sits on the seam between cam and
  // gameplay in a split, near the top otherwise — clear of the subtitles.
  let hookFields: Partial<RenderClipInput> = {};
  const hookText = aiCaption === "off" ? "" : ai?.plan?.hookCaption ?? "";
  if (hookText && !look.caption) {
    const seam = isSplit && look.split ? splitSlots(look.split)[0].h * 100 : 14;
    hookFields = {
      caption: hookText,
      captionX: 50,
      captionY: Math.round(seam),
      captionSize: 1.15,
      // Caption windows are TIMELINE time (0 = the clip's first frame) to
      // renderClip; 0/0 means "whole clip", hence the tiny start offset for a hook.
      ...(aiCaption === "full"
        ? { captionStart: 0, captionEnd: 0 }
        : { captionStart: 0.01, captionEnd: HOOK_CAPTION_SEC }),
    };
  }

  const { url } = await renderClip({
    ...look,
    ...styled,
    ...subtitleFields,
    ...hookFields,
    userId: pilot.userId!,
    recordKind: "autopilot",
    countsQuota: true,
    videoUrl: section.videoUrl,
    srcW: section.width,
    srcH: section.height,
    fps: 30,
    duration: secLen,
    trimStart: finalStart,
    trimEnd: finalEnd,
    title,
  });

  // Decide where it goes: only auto-post when it clears the confidence bar,
  // is a genuine spike over the baseline (lift), AND the AI judges the
  // rendered clip to stand on its own (when available).
  const autoPost = !!pilot.autoPost && job.confidence >= (pilot.minConfidence ?? 0) && job.standsOut && aiPass;
  // Post title: the AI's title for THIS moment; the stream title (the same
  // for every clip of a broadcast, and full of 🔴 spam) is only a fallback.
  const postTitle = (ai?.plan?.title || title).slice(0, 100);
  const link = channelLink(pilot);
  const credit = `🎥 ${channelName} on ${src === "kick" ? "Kick" : "Twitch"} — ${link}`;
  // Description: the title plus a credit line back to the streamer —
  // clip channels that credit the source get far fewer claims/strikes.
  // "AI post caption": the AI's description + hashtags replace the title line.
  const fullContent = (look.caption as string) || `${(aiPostCaption && ai?.plan?.postCaption) || postTitle}\n\n${credit}`;
  const baseMeta = {
    source: "autopilot",
    autoPilotId: pilot.id,
    confidence: job.confidence,
    lift: Number.isFinite(job.momentLift) ? Math.round(job.momentLift * 10) / 10 : null,
    clipRequested: !!m.clipRequested,
    viralityScore: ai?.score ?? null,
    viralityVerdict: ai?.verdict ?? null,
    hookStrength: ai?.hookStrength ?? null,
    hookTrimSec: hookTrimSec > 0 ? hookTrimSec : null,
    tailTrimSec: tailTrimSec > 0 ? tailTrimSec : null,
    hookCaption: hookFields.caption ?? null,
    postCaption: (aiPostCaption && ai?.plan?.postCaption) || null,
    facecam,
    clipLength: Math.round((finalEnd - finalStart) * 10) / 10,
    ...(style ? { style: style.name, editNotes } : {}),
    ...(job.live ? { live: true } : {}),
    ...job.extraMeta,
    vodId: job.vodId,
    moment: m.t,
    isShort: true,
    videoTitle: postTitle,
    tags: [channelName, src, "streamer clips"],
    streamTitle: job.vodTitle,
  };
  const release = new Date(autoPost ? job.releaseAt : Date.now()).getTime();
  // One row per target account. They share a group id so review/approve and
  // the dashboard treat them as one clip going out everywhere.
  const groupId = targets.length > 1 ? randomUUID() : null;
  const inserted = await db.insert(posts).values(targets.map(({ account, offsetMin }) => {
    const platform = account.platform;
    // X has a tight limit: keep the title + credit rather than a cut-off AI paragraph.
    const content = platform === "twitter"
      ? fitCaption(`${postTitle}\n\n🎥 ${link}`, platform)
      : fitCaption(fullContent, platform);
    return {
      accountId: account.id,
      platform,
      content,
      mediaUrls: JSON.stringify([url]),
      metadata: JSON.stringify({ ...baseMeta, offsetMin, ...(platform === "instagram" ? { type: "reel" } : {}) }),
      scheduledAt: new Date(release + (autoPost ? offsetMin * 60_000 : 0)).toISOString(),
      status: autoPost ? "scheduled" : "draft",
      campaignId: tmpl.campaignId ?? null,
      groupId,
    };
  })).returning({ id: posts.id });
  const row = inserted[0];
  return { postId: row.id, url, ai, autoPost };
}

const NO_ACCOUNT = "None of this pilot's accounts are connected. Reconnect one, or edit the pilot and pick another.";

// Plan, monthly clip quota and somewhere to post — re-checked every run so a
// long-lived schedule can't overspend after a downgrade or month rollover.
async function runGate(pilot: AutoPilot) {
  const plan = await getUserPlan(pilot.userId!);
  const quota = await checkAutoClipQuota(pilot.userId!);
  if (!quota.enabled) return { ok: false as const, error: "Auto-Pilot is not available on the current plan.", skipped: "plan does not allow auto-pilot" };
  if (quota.remaining <= 0) return { ok: false as const, error: `Monthly cap reached (${quota.used}/${quota.limit} clips).`, skipped: "monthly cap reached" };
  const ids = parseTargets(pilot.targets, pilot.targetAccountId).map((t) => t.accountId);
  const connected = ids.length
    ? await db.select({ id: accounts.id, isActive: accounts.isActive }).from(accounts)
        .where(and(eq(accounts.userId, pilot.userId!), inArray(accounts.id, ids)))
    : [];
  if (!connected.some((a) => a.isActive !== false)) return { ok: false as const, error: NO_ACCOUNT, skipped: "no connected account" };
  return { ok: true as const, plan, remaining: quota.remaining };
}

// deadline (epoch ms): no new clip render starts after it, so one invocation
// finishes (and saves its bookkeeping) inside the function's time limit.
// Moments left over are picked up by a follow-up run a few minutes later.
export type RunOpts = { deadline?: number };
const outOfTime = (opts: RunOpts) => opts.deadline != null && Date.now() > opts.deadline;

// The outside world, in one place so scripts/test-auto-pilot.ts can stand in for it.
export const engine = {
  getArchiveVods, getLiveStatus, getTopClips, scanTwitchVodHighlights,
  getKickVods, getKickTopClips, scanKickVodHighlights, produceClip,
};

// A run can't outlive the 300s function limit, so an older claim was killed.
const RUN_STALE_MS = 6 * 60_000;
/** Is a run of this pilot going on right now? */
export const isRunning = (p: Pick<AutoPilot, "runningSince">, now = Date.now()) =>
  !!p.runningSince && now - Date.parse(p.runningSince) < RUN_STALE_MS;

export async function runOneAutoPilot(pilot: AutoPilot, opts: RunOpts = {}): Promise<RunResult> {
  await ensureAutoPilotColumns();
  // One run at a time: "Run now" during a scheduled run would clip the same
  // moments twice. nextRunAt moves ahead too, so a run that gets killed is
  // retried later rather than straight away, over and over.
  const now = Date.now();
  const claimed = await db.update(autoPilots)
    .set({ runningSince: new Date(now).toISOString(), nextRunAt: new Date(now + 30 * 60_000).toISOString() })
    .where(and(
      eq(autoPilots.id, pilot.id),
      or(isNull(autoPilots.runningSince), lt(autoPilots.runningSince, new Date(now - RUN_STALE_MS).toISOString())),
    ))
    .returning();
  if (claimed.length === 0) {
    return { pilotId: pilot.id, produced: 0, busy: true, skipped: "already running", note: "This pilot is already clipping." };
  }
  try {
    return await dispatch(claimed[0], opts);
  } finally {
    await db.update(autoPilots).set({ runningSince: null }).where(eq(autoPilots.id, pilot.id)).catch(() => {});
  }
}

async function dispatch(pilot: AutoPilot, opts: RunOpts): Promise<RunResult> {
  if (pilot.platform === "kick") {
    // Live mode is Twitch-only (it follows Twitch's live-recording VOD); a
    // Kick pilot clips each finished stream, or the channel's top clips.
    return pilot.source === "top_clips" ? runKickTopClipsPass(pilot, opts) : runKickScheduledPass(pilot, opts);
  }
  if (pilot.platform !== "twitch") {
    return { pilotId: pilot.id, produced: 0, skipped: `platform ${pilot.platform} not supported yet` };
  }
  if (pilot.source === "top_clips") return runTopClipsPass(pilot, opts);
  return pilot.liveMode ? runLivePass(pilot, opts) : runScheduledPass(pilot, opts);
}

/** Bookkeeping shared by every non-live pass: save the outcome, report it. */
async function finish(pilot: AutoPilot, r: Omit<RunResult, "pilotId" | "note">, o: RunOutcome): Promise<RunResult> {
  const text = await markRun(pilot, o);
  return { pilotId: pilot.id, ...r, note: text };
}
const quoted = (t: string) => `“${t.length > 60 ? `${t.slice(0, 59).trimEnd()}…` : t}”`;
const clipsText = (n: number) => `${n} clip${n === 1 ? "" : "s"}`;
/** "2 scheduled, 1 waiting for your review" */
function madeText(produced: number, scheduled: number): string {
  const review = produced - scheduled;
  return [scheduled && `${scheduled} scheduled`, review && `${review} waiting for your review`].filter(Boolean).join(", ");
}

type Produced = { produced: number; scheduled: number; leftover: number };
/**
 * Make each job's clip, handing the next free post time to the ones that
 * auto-post. One bad moment doesn't sink the run; running out of time leaves
 * the rest (`leftover`) for a follow-up run.
 */
async function produceAll(ctx: PilotContext, jobs: Omit<ClipJob, "releaseAt">[], opts: RunOpts): Promise<Produced> {
  const slots = await freeSlots(ctx.pilot, ctx.targets.map((t) => ({ accountId: t.account.id, offsetMin: t.offsetMin })), jobs.length);
  let produced = 0, scheduled = 0;
  for (let i = 0; i < jobs.length; i++) {
    if (outOfTime(opts)) return { produced, scheduled, leftover: jobs.length - i };
    try {
      const made = await engine.produceClip(ctx, { ...jobs[i], releaseAt: slots[scheduled] });
      produced++;
      if (made.autoPost) scheduled++;
    } catch (err) {
      console.error(`[auto-pilot] pilot ${ctx.pilot.id} clip ${i} (${jobs[i].vodId} @${jobs[i].moment.t}s) failed:`, err);
    }
  }
  return { produced, scheduled, leftover: 0 };
}

// ── Top clips: the channel's most-viewed Twitch clips of the last 24h / 7d ──
//
// Viewers already picked these moments (and the view count ranks them), so no
// chat scan is needed: each clip is re-cut from its VOD — with a little
// lead-in and room for the AI to find the hook/payoff — then edited with the
// template exactly like a chat-spike moment. Clips whose VOD is gone (deleted,
// expired, sub-only) are skipped. Never re-uses a clip or a moment this
// pilot already produced.
const TOP_CLIPS_FETCH = 40;
const TOP_CLIP_LEAD_IN = 3;          // seconds kept before the clip's own start
const SAME_MOMENT_SEC = 45;          // two clips this close in one VOD = the same moment

async function usedMoments(pilotId: number): Promise<{ clipIds: Set<string>; moments: { vodId: string; t: number }[] }> {
  const res = await client.execute({
    sql: `SELECT COALESCE(json_extract(metadata, '$.twitchClipId'), json_extract(metadata, '$.kickClipId')) AS cid,
                 json_extract(metadata, '$.vodId') AS vod,
                 json_extract(metadata, '$.moment') AS t
            FROM posts WHERE json_extract(metadata, '$.autoPilotId') = ?`,
    args: [pilotId],
  });
  const clipIds = new Set<string>();
  const moments: { vodId: string; t: number }[] = [];
  for (const r of res.rows as unknown as { cid: string | null; vod: string | null; t: number | null }[]) {
    if (r.cid) clipIds.add(String(r.cid));
    if (r.vod && r.t != null) moments.push({ vodId: String(r.vod), t: Number(r.t) });
  }
  return { clipIds, moments };
}

/** Shared end of both top-clips passes. */
async function finishTopClips(pilot: AutoPilot, made: Produced): Promise<RunResult> {
  const { produced, scheduled, leftover } = made;
  if (produced === 0) {
    return finish(pilot, { produced }, { failed: true, error: "The clips failed to render." });
  }
  return finish(pilot, { produced }, {
    note: `Made ${clipsText(produced)} from their top clips: ${madeText(produced, scheduled)}.${leftover ? ` ${leftover} more on the way.` : ""}`,
    pendingClips: leftover, retryMin: leftover ? FOLLOW_UP_MIN : undefined,
  });
}

async function runTopClipsPass(pilot: AutoPilot, opts: RunOpts): Promise<RunResult> {
  const now = new Date();
  try {
    const gate = await runGate(pilot);
    if (!gate.ok) return finish(pilot, { produced: 0, skipped: gate.skipped }, { error: gate.error });
    const login = parseTwitchLogin(pilot.channel);
    const windowDays = pilot.clipWindow === 7 ? 7 : 1;
    const data = await engine.getTopClips(login, windowDays, TOP_CLIPS_FETCH);
    if (!data) return finish(pilot, { produced: 0, skipped: "channel not found" }, { error: `No Twitch channel called "${login}".` });
    const since = now.getTime() - windowDays * 86_400_000;
    const span = windowDays === 1 ? "24 hours" : "7 days";
    const inWindow = data.clips.filter((c) => Date.parse(c.created_at) >= since);
    if (inWindow.length === 0) {
      return finish(pilot, { produced: 0, skipped: `no clips in the last ${span}` }, { note: `Viewers made no clips in the last ${span}.` });
    }

    const want = Math.min(clipsWanted(pilot, gate), pilot.pendingClips || Infinity);
    const used = await usedMoments(pilot.id);
    const taken = [...used.moments];
    const overlaps = (vodId: string, t: number) => taken.some((m) => m.vodId === vodId && Math.abs(m.t - t) < SAME_MOMENT_SEC);

    // Most-viewed first (Twitch already ranks them); one clip per moment.
    const picks: { clip: (typeof inWindow)[number]; t: number }[] = [];
    let noVod = 0;
    for (const c of [...inWindow].sort((a, b) => b.view_count - a.view_count)) {
      if (picks.length >= want) break;
      if (used.clipIds.has(c.id)) continue;
      if (!c.vod_id || c.vod_offset == null) { noVod++; continue; }
      // "Peak" for produceClip: the section then starts TOP_CLIP_LEAD_IN before
      // the clip and runs SECTION_LENGTH, covering the whole (≤60s) clip.
      const t = Math.max(0, c.vod_offset - TOP_CLIP_LEAD_IN) + SECTION_PAD_BEFORE;
      if (overlaps(c.vod_id, t)) continue;
      taken.push({ vodId: c.vod_id, t });
      picks.push({ clip: c, t });
    }
    if (picks.length === 0) {
      const why = noVod > 0 && noVod === inWindow.filter((c) => !used.clipIds.has(c.id)).length
        ? "Their top clips have no VOD to cut from (VODs off, expired or subscriber-only)."
        : null;
      return finish(pilot, { produced: 0, skipped: why ?? "no new top clips" }, why ? { error: why } : { note: `No new top clips in the last ${span}.` });
    }

    const ctx = await loadContext(pilot, data.channel.displayName);
    const topViews = Math.max(1, picks[0].clip.view_count);
    return finishTopClips(pilot, await produceAll(ctx, picks.map(({ clip, t }) => ({
      vodId: clip.vod_id!, vodTitle: clip.title, moment: { t, msgsPer5: 0 },
      // Relative to this run's most-viewed clip.
      confidence: Math.round((clip.view_count / topViews) * 100),
      momentLift: NaN,
      standsOut: true,   // viewers clipped it — a direct human vote
      extraMeta: { twitchClipId: clip.id, twitchClipUrl: clip.url, twitchClipViews: clip.view_count, clippedBy: clip.creator_name },
    })), opts));
  } catch (err) {
    return crashed(pilot, err);
  }
}

/** Clips this run may make: the pilot's setting, within plan, quota and time. */
function clipsWanted(pilot: AutoPilot, gate: { plan: Awaited<ReturnType<typeof getUserPlan>>; remaining: number }): number {
  return Math.min(cappedClipsPerRun(gate.plan, pilot.clipsPerRun ?? 3), gate.remaining, MAX_CLIPS_PER_INVOCATION);
}

/** A run that threw: retried shortly, since it's nearly always a passing outage. */
async function crashed(pilot: AutoPilot, err: unknown): Promise<RunResult> {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[auto-pilot] pilot ${pilot.id} run error:`, message);
  return finish(pilot, { produced: 0, error: message }, { failed: true, error: message })
    .catch(() => ({ pilotId: pilot.id, produced: 0, error: message }));
}

// ── Scheduled: clip the newest FINISHED stream(s) ───────────────────────────

type SourceVod = { uuid: string; title: string; startTime: string; durationSec: number; recording: boolean };
const MIN_VOD_SEC = 300;
// Streams started this close before the newest one are the same sitting (a
// crash, a restart): each gets clipped, oldest first.
const SAME_SITTING_MS = 18 * 3_600_000;
// How often to look again while waiting for a broadcast to end.
const STILL_LIVE_MIN = 60;
// How soon to continue when a run stopped with work left.
const FOLLOW_UP_MIN = 10;

/**
 * Which finished streams haven't been handled yet, oldest first.
 *
 * This goes by when the last handled stream STARTED, not by when the pilot last
 * ran: a run that finds the creator still live must not make that very stream
 * look old once it ends.
 */
export function pendingStreams<V extends SourceVod>(pilot: AutoPilot, vods: V[]): V[] {
  const finished = vods.filter((v) => !v.recording && v.durationSec >= MIN_VOD_SEC)
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
  const last = vods.find((v) => v.uuid === pilot.lastVodId);
  let handledTo = Math.max(pilot.lastVodAt ? Date.parse(pilot.lastVodAt) : 0, last ? Date.parse(last.startTime) : 0) || null;
  // Pilots from before lastVodAt whose last VOD has since expired: the run time
  // is all there is to go by, with room for a stream that was on at the time.
  if (handledTo == null && pilot.lastVodId && pilot.lastRunAt) handledTo = Date.parse(pilot.lastRunAt) - 48 * 3_600_000;
  // First run: take the newest finished stream so the pilot does something
  // right away instead of waiting for the next one.
  if (handledTo == null) return finished.slice(0, 1);
  const since = handledTo;
  const fresh = finished.filter((v) => v.uuid !== pilot.lastVodId && Date.parse(v.startTime) > since);
  const newest = fresh[0] ? Date.parse(fresh[0].startTime) : 0;
  return fresh.filter((v) => newest - Date.parse(v.startTime) < SAME_SITTING_MS).reverse();
}

type StreamScan = Awaited<ReturnType<typeof scanTwitchVodHighlights>>;

/**
 * Clip one stream (or `range` of it) and save the outcome. `partial`: it's a
 * marathon that's still going, so only the offset advances.
 */
async function clipStream(pilot: AutoPilot, opts: RunOpts, a: {
  vod: SourceVod; channelName: string; want: number; moreStreams: boolean;
  range?: { from: number; to: number }; partial?: boolean;
  scan: (count: number) => Promise<StreamScan>;
}): Promise<RunResult> {
  const { vod, range } = a;
  const name = quoted(vod.title);
  // What marks this (part of the) stream as handled.
  const done: Partial<RunOutcome> = a.partial
    ? { patch: { liveVodId: vod.uuid, liveOffset: range!.to } }
    : { done: vod };
  const next = a.moreStreams ? FOLLOW_UP_MIN : undefined;

  // Clips an earlier run already made from it (that run ran out of time).
  const made = (await usedMoments(pilot.id)).moments
    .filter((m) => m.vodId === vod.uuid && (!range || (m.t >= range.from && m.t <= range.to)));
  const left = a.want - made.length;
  if (left <= 0) {
    return finish(pilot, { produced: 0, vodId: vod.uuid, skipped: "stream already clipped" }, { note: `${name} is already clipped.`, retryMin: next, ...done });
  }

  const scan = await a.scan(a.want);
  if (!scan.ok) {
    // 5xx: chat replay or the site is having trouble, worth another try.
    // Anything else won't change (too short, no chat): move on.
    return scan.status >= 500
      ? finish(pilot, { produced: 0, vodId: vod.uuid, skipped: scan.error }, { failed: true, error: `Couldn't scan ${name}: ${scan.error}`, giveUp: { name, ...done } })
      : finish(pilot, { produced: 0, vodId: vod.uuid, skipped: scan.error }, { error: `Skipped ${name}: ${scan.error}`, retryMin: next, ...done });
  }
  const moments = scan.moments
    .filter((m) => !made.some((u) => Math.abs(u.t - m.t) < SAME_MOMENT_SEC)).slice(0, left);
  if (moments.length === 0) {
    return finish(pilot, { produced: 0, vodId: vod.uuid, skipped: "no highlights" }, { note: `No standout moments in ${name}.`, retryMin: next, ...done });
  }

  // Confidence = relative match strength within this batch (top moment = 100).
  const maxScore = Math.max(...scan.moments.map((m) => m.score), 1);
  const ctx = await loadContext(pilot, a.channelName);
  const { produced, scheduled, leftover } = await produceAll(ctx, moments.map((m) => {
    // How far this moment spikes above the VOD's normal chat level — an
    // absolute check, unlike confidence which is only relative to this batch.
    const momentLift = lift(m.msgsPer5, scan.baselineMsgsPer5);
    return {
      vodId: vod.uuid, vodTitle: vod.title, moment: m,
      confidence: Math.round((m.score / maxScore) * 100),
      momentLift,
      // A genuine spike over baseline, OR chat explicitly asking to clip
      // it — a "!clip" is a direct human vote, so it clears the bar even
      // when the raw chat-rate lift is only marginal.
      standsOut: (m.msgsPer5 > 0 && momentLift >= MIN_AUTOPOST_LIFT) || !!m.clipRequested,
    };
  }), opts);

  if (produced === 0) {
    // Everything failed (CDN hiccup, render crash…), or scanning used up the
    // time: the stream isn't done, so try it again.
    return finish(pilot, { produced, vodId: vod.uuid }, {
      failed: true, error: leftover ? `Ran out of time on ${name}.` : `The clips from ${name} failed to render.`, giveUp: { name, ...done },
    });
  }
  const text = `Made ${clipsText(produced)} from ${name}: ${madeText(produced, scheduled)}.`;
  return leftover
    ? finish(pilot, { produced, vodId: vod.uuid }, { note: `${text} ${leftover} more on the way.`, retryMin: FOLLOW_UP_MIN })
    : finish(pilot, { produced, vodId: vod.uuid }, { note: text, retryMin: next, ...done });
}

/** Nothing finished to clip: say why, and look again soon if they're live. */
function nothingNew(pilot: AutoPilot, live: boolean): Promise<RunResult> {
  return live
    ? finish(pilot, { produced: 0, skipped: "stream still live — waiting for it to end" }, { note: "They're live right now. This stream gets clipped once it ends.", retryMin: STILL_LIVE_MIN })
    : finish(pilot, { produced: 0, skipped: "no new vod" }, { note: "No new stream since the last one." });
}

async function runScheduledPass(pilot: AutoPilot, opts: RunOpts): Promise<RunResult> {
  try {
    const gate = await runGate(pilot);
    if (!gate.ok) return finish(pilot, { produced: 0, skipped: gate.skipped }, { error: gate.error });

    const login = parseTwitchLogin(pilot.channel);
    const data = await engine.getArchiveVods(login);
    if (!data) return finish(pilot, { produced: 0, skipped: "channel not found" }, { error: `No Twitch channel called "${login}".` });
    if (data.vods.length === 0) {
      return finish(pilot, { produced: 0, skipped: "no vods" }, { error: `No VODs found for "${login}". Their VODs may be off or subscriber-only.` });
    }
    const want = clipsWanted(pilot, gate);
    const todo = pendingStreams(pilot, data.vods);
    const clip = (vod: SourceVod, range?: { from: number; to: number }, partial = false) => clipStream(pilot, opts, {
      vod, range, partial, want, channelName: data.channel.displayName, moreStreams: todo.length > 1,
      scan: (count) => engine.scanTwitchVodHighlights(vod.uuid, vod.durationSec, count, [], range),
    });

    // A broadcast that's still live isn't finished: clipping it now would take
    // only its first part. Wait for it to end (Live mode is the option that
    // clips while live) — unless it's a marathon: 24/7 streams can stay live
    // for days. Once one has run long enough, clip what's recorded so far and
    // remember how far we got (liveVodId/liveOffset), so the next run and the
    // finished VOD continue from there.
    const fresh = todo[0];
    if (!fresh) {
      const rec = data.vods.find((v) => v.recording);
      if (rec && rec.durationSec >= MARATHON_MIN_SEC) {
        const from = pilot.liveVodId === rec.uuid ? (pilot.liveOffset ?? 0) : 0;
        const to = rec.durationSec - LIVE_EDGE_MARGIN;
        if (to - from >= MARATHON_MIN_NEW_SEC) return clip(rec, { from, to }, true);
        return finish(pilot, { produced: 0, skipped: "stream still live — waiting for more of it" }, { note: "They're still live. Vybe clips the new part on the next check." });
      }
      return nothingNew(pilot, !!rec);
    }
    if (pilot.liveVodId === fresh.uuid && (pilot.liveOffset ?? 0) > 0) {
      // The marathon has ended: only its not-yet-scanned tail is new.
      const from = pilot.liveOffset ?? 0;
      if (fresh.durationSec - from < 120) {
        return finish(pilot, { produced: 0, vodId: fresh.uuid, skipped: "stream already clipped" }, { note: `${quoted(fresh.title)} is already clipped.`, done: fresh });
      }
      return clip(fresh, { from, to: fresh.durationSec });
    }
    return clip(fresh);
  } catch (err) {
    return crashed(pilot, err);
  }
}

// ── Kick: newest finished stream(s) ──────────────────────────────────────────
//
// Same idea as the Twitch scheduled pass: Kick's chat replay (sampled in ~5s
// windows) + the VOD's audio find the moments; each is cut from the VOD and
// edited with the template. Kick sits behind Cloudflare, so a block means
// "retry soon" — it never marks the stream as done by itself.
async function runKickScheduledPass(pilot: AutoPilot, opts: RunOpts): Promise<RunResult> {
  try {
    const gate = await runGate(pilot);
    if (!gate.ok) return finish(pilot, { produced: 0, skipped: gate.skipped }, { error: gate.error });
    const slug = parseKickSlug(pilot.channel);
    const data = await engine.getKickVods(slug);
    if (!data) return finish(pilot, { produced: 0, skipped: "channel not found" }, { error: `No Kick channel called "${slug}".` });
    if (data.vods.length === 0) {
      return finish(pilot, { produced: 0, skipped: "no vods" }, { error: `No VODs found for "${slug}" — their VODs may be off.` });
    }
    const todo = pendingStreams(pilot, data.vods);
    const fresh = todo[0];
    if (!fresh) return nothingNew(pilot, data.vods.some((v) => v.recording) || !!data.channel.live);
    return clipStream(pilot, opts, {
      vod: fresh, want: clipsWanted(pilot, gate), channelName: data.channel.displayName, moreStreams: todo.length > 1,
      scan: (count) => engine.scanKickVodHighlights({
        channelId: data.channel.id, startTime: fresh.startTime, durationSec: fresh.durationSec, count, vodRef: fresh.uuid,
      }),
    });
  } catch (err) {
    return crashed(pilot, err);
  }
}

// ── Kick top clips: the channel's most-viewed clips of the last 24h / 7d ────
//
// Kick clips don't say where they sit in the VOD, so each clip is cut from
// its own playlist (≤ 90s) and edited with the template like any moment.
async function runKickTopClipsPass(pilot: AutoPilot, opts: RunOpts): Promise<RunResult> {
  const now = new Date();
  try {
    const gate = await runGate(pilot);
    if (!gate.ok) return finish(pilot, { produced: 0, skipped: gate.skipped }, { error: gate.error });
    const slug = parseKickSlug(pilot.channel);
    const windowDays = pilot.clipWindow === 7 ? 7 : 1;
    const span = windowDays === 1 ? "24 hours" : "7 days";
    const data = await engine.getKickTopClips(slug, windowDays, TOP_CLIPS_FETCH);
    if (!data) return finish(pilot, { produced: 0, skipped: "channel not found" }, { error: `No Kick channel called "${slug}".` });
    const since = now.getTime() - windowDays * 86_400_000;
    const used = await usedMoments(pilot.id);
    const fresh = data.clips
      .filter((c) => Date.parse(c.created_at) >= since && c.duration >= 5 && !used.clipIds.has(c.id))
      .sort((a, b) => b.view_count - a.view_count);
    if (fresh.length === 0) {
      return finish(pilot, { produced: 0, skipped: `no new clips in the last ${span}` }, { note: `No new viewer clips in the last ${span}.` });
    }

    const picks = fresh.slice(0, Math.min(clipsWanted(pilot, gate), pilot.pendingClips || Infinity));
    const ctx = await loadContext(pilot, data.channel.displayName);
    const topViews = Math.max(1, picks[0].view_count);
    return finishTopClips(pilot, await produceAll(ctx, picks.map((clip) => {
      const length = Math.min(clip.duration, 90);
      return {
        vodId: clip.livestreamId ?? `clip:${clip.id}`, vodTitle: clip.title,
        // Clippers stop recording just after the moment — the peak sits late in the clip.
        moment: { t: Math.round(length * 0.7), msgsPer5: 0 },
        confidence: Math.round((clip.view_count / topViews) * 100),
        momentLift: NaN,
        standsOut: true,   // viewers clipped it — a direct human vote
        section: {
          length,
          load: (peakOffset: number) => extractKickClip(
            clip.videoUrl, length,
            { id: clip.id, title: clip.title, streamer: data.channel.displayName, pageUrl: clip.url },
            { peakOffset },
          ),
        },
        extraMeta: { kickClipId: clip.id, kickClipUrl: clip.url, kickClipViews: clip.view_count, clippedBy: clip.creator_name },
      };
    }), opts));
  } catch (err) {
    return crashed(pilot, err);
  }
}

// ── Live: clip the broadcast while it's live, window by window ──────────────
//
// Every ~10 min: is the channel live with its broadcast being recorded? Scan
// only the part of the in-progress VOD not scanned yet (minus the newest 75s,
// which a clip around a late peak would still need), clip moments that are
// genuine spikes against the RUNNING chat baseline of the whole broadcast so
// far, and post/queue them right away. When the broadcast ends, one last pass
// covers its tail. State resets when a new broadcast starts.
async function runLivePass(pilot: AutoPilot, opts: RunOpts): Promise<RunResult> {
  const now = new Date();
  const result: RunResult = { pilotId: pilot.id, produced: 0 };
  const next = new Date(now.getTime() + LIVE_POLL_MS).toISOString();
  const save = async (patch: Partial<typeof autoPilots.$inferInsert>) => {
    if (!(await stillSame(pilot))) return;
    result.note = patch.lastError ?? patch.lastResult ?? undefined;
    await db.update(autoPilots).set({ lastRunAt: now.toISOString(), nextRunAt: next, failCount: 0, lastResult: null, ...patch }).where(eq(autoPilots.id, pilot.id));
  };
  // The same window failing again and again must not block the rest of the stream.
  const fails = (pilot.failCount ?? 0) + 1;
  const giveUp = fails >= MAX_ATTEMPTS;

  try {
    const gate = await runGate(pilot);
    if (!gate.ok) {
      await save({ lastError: gate.error });
      return { ...result, skipped: gate.skipped };
    }

    const login = parseTwitchLogin(pilot.channel);
    const status = await engine.getLiveStatus(login);
    if (!status) {
      await save({ lastError: `No Twitch channel called "${login}".`, liveState: "offline" });
      return { ...result, skipped: "channel not found" };
    }

    // Which broadcast to work on: the one recording now, or — if the one we
    // were following just ended — its finished VOD, for a final pass.
    let vod: { uuid: string; durationSec: number; recording: boolean; title: string; startTime?: string } | null = null;
    if (status.recordingVod) {
      vod = { ...status.recordingVod, recording: true };
    } else if (pilot.liveVodId && status.latestVod?.uuid === pilot.liveVodId && (pilot.liveOffset ?? 0) < status.latestVod.durationSec - 30) {
      vod = { uuid: status.latestVod.uuid, durationSec: status.latestVod.durationSec, recording: false, title: "Stream" };
    }

    if (!vod) {
      const vodsOff = status.live; // live, but no recording archive
      await save({
        liveState: vodsOff ? "vods_off" : "offline",
        lastResult: "They're offline. Clipping starts when they go live.",
        lastError: vodsOff ? "Live now, but this channel's VODs are off or subscriber-only — Live mode needs public VODs." : null,
      });
      return { ...result, skipped: vodsOff ? "live but no vod" : "offline" };
    }

    // New broadcast → reset per-stream state. Joining mid-stream starts a bit
    // back from "now" rather than at the top of a long stream.
    const isNew = vod.uuid !== pilot.liveVodId;
    let offset = isNew ? Math.max(0, vod.durationSec - LIVE_FIRST_LOOKBACK) : (pilot.liveOffset ?? 0);
    let clipsSoFar = isNew ? 0 : (pilot.liveClips ?? 0);
    let baseline = isNew ? null : pilot.liveBaseline ?? null;
    let samples = isNew ? 0 : (pilot.liveSamples ?? 0);
    let scoreRef = isNew ? null : pilot.liveScoreRef ?? null;
    let windows = isNew ? 0 : (pilot.liveWindows ?? 0);

    const planCap = cappedClipsPerRun(gate.plan, pilot.clipsPerRun ?? 3);
    const edge = vod.recording ? vod.durationSec - LIVE_EDGE_MARGIN : vod.durationSec;
    const to = Math.min(edge, offset + LIVE_MAX_WINDOW);
    const liveState = vod.recording ? "live" : "offline";

    if (clipsSoFar >= planCap) {
      await save({ liveVodId: vod.uuid, liveOffset: Math.max(offset, to), liveClips: clipsSoFar, liveState, lastError: null, lastResult: `Made all ${clipsText(planCap)} for this stream.` });
      return { ...result, vodId: vod.uuid, skipped: `stream cap reached (${planCap} clips)` };
    }
    if (to - offset < (vod.recording ? LIVE_MIN_WINDOW : 120)) {
      // Not enough new stream yet — or a finished tail too short to bother.
      await save({
        liveVodId: vod.uuid, liveOffset: vod.recording ? offset : vod.durationSec,
        liveClips: clipsSoFar, liveBaseline: baseline, liveSamples: samples,
        liveScoreRef: scoreRef, liveWindows: windows, liveState, lastError: null,
        lastResult: vod.recording ? "Watching the stream. Not enough new footage to scan yet." : "The stream ended. Waiting for the next one.",
      });
      return { ...result, vodId: vod.uuid, skipped: "waiting for more stream" };
    }

    const want = Math.min(LIVE_MAX_CLIPS_PER_PASS, planCap - clipsSoFar, gate.remaining);
    const scan = await engine.scanTwitchVodHighlights(vod.uuid, vod.durationSec, Math.max(want * 2, 3), [], { from: offset, to });
    if (!scan.ok) {
      // Keep the offset (saved even when just joining, or a new broadcast would
      // inherit the last one's): a passing chat/CDN failure retries the window.
      await save({
        liveVodId: vod.uuid, liveOffset: giveUp ? to : offset, liveClips: clipsSoFar,
        liveBaseline: baseline, liveSamples: samples, liveScoreRef: scoreRef, liveWindows: windows, liveState,
        failCount: giveUp ? 0 : fails, lastError: `Live scan failed: ${scan.error}`,
      });
      return { ...result, vodId: vod.uuid, skipped: scan.error };
    }

    const before = { liveBaseline: baseline, liveSamples: samples, liveScoreRef: scoreRef, liveWindows: windows };
    // Running chat baseline across every window of this broadcast, so "is
    // this a spike?" is judged against the whole stream so far, not just a
    // quiet (or hyped) last few minutes.
    if (scan.baselineMsgsPer5 > 0 && scan.scanned > 0) {
      baseline = baseline == null
        ? scan.baselineMsgsPer5
        : (baseline * samples + scan.baselineMsgsPer5 * scan.scanned) / (samples + scan.scanned);
      samples += scan.scanned;
    }
    const ref = baseline ?? scan.baselineMsgsPer5;

    // Which moments are genuinely clip-worthy? Chat-rate lift alone can't
    // decide on big channels: a chat-replay page holds ~50 messages, so the
    // measured rate saturates (~45 msgs/5s) and nothing ever reads as a 2×
    // spike. The scanner's fused score (hype, sharpness, clip requests,
    // audio) still separates moments, so a moment qualifies when it
    //   • clearly beats this window's other candidates (≥1.5× the median), AND
    //   • beats this stream's typical best-moment-per-window (≥1.1× the
    //     running mean), so a dull stretch's "best" doesn't get clipped —
    // or, regardless: a real chat-rate spike (smaller channels) or chat
    // explicitly asking to clip it.
    const scores = scan.moments.map((m) => m.score).sort((a, b) => a - b);
    const median = scores.length ? scores[Math.floor((scores.length - 1) / 2)] : 0;
    const top = scores.length ? scores[scores.length - 1] : 0;
    const bar = Math.max(median * 1.5, scoreRef != null ? scoreRef * 1.1 : 0);
    const picks = scan.moments
      .map((m) => ({ m, l: lift(m.msgsPer5, ref) }))
      .filter(({ m, l }) => !!m.clipRequested || (m.msgsPer5 > 0 && l >= MIN_AUTOPOST_LIFT) || (median > 0 && m.score >= bar))
      .sort((a, b) => b.m.score - a.m.score)
      .slice(0, want);
    const confDenom = scoreRef ?? Math.max(1, median);
    // Fold this window's best into the running reference AFTER judging it.
    if (top > 0) { scoreRef = scoreRef == null ? top : (scoreRef * windows + top) / (windows + 1); windows += 1; }

    let produced = 0;
    if (picks.length > 0) {
      const ctx = await loadContext(pilot, login);
      for (const { m, l } of picks) {
        if (outOfTime(opts)) break;
        try {
          await engine.produceClip(ctx, {
            vodId: vod.uuid, vodTitle: vod.title, moment: m,
            // Live confidence: how far the moment's score clears the stream's
            // typical best (1.1× ≈ 60, 1.5× ≈ 100); a clip request floors at 80.
            confidence: Math.max(m.clipRequested ? 80 : 0, Math.min(100, Math.round((m.score / confDenom - 0.5) * 100))),
            momentLift: l,
            standsOut: true,
            releaseAt: new Date(Date.now() + LIVE_RELEASE_DELAY_MS).toISOString(),
            live: true,
          });
          produced++;
        } catch (err) {
          console.error(`[auto-pilot] pilot ${pilot.id} live clip at ${m.t}s failed:`, err);
        }
      }
    }
    if (picks.length > 0 && produced === 0 && !giveUp) {
      // Nothing rendered: leave this window (and the running averages) as they
      // were, so the next check has another go at the same moments.
      await save({ liveVodId: vod.uuid, liveOffset: offset, liveClips: clipsSoFar, ...before, liveState, failCount: fails, lastError: "Live clips failed to render. Trying again shortly." });
      return { ...result, vodId: vod.uuid };
    }
    clipsSoFar += produced;
    offset = to;

    await save({
      liveVodId: vod.uuid, liveOffset: offset, liveClips: clipsSoFar,
      liveBaseline: baseline, liveSamples: samples, liveScoreRef: scoreRef, liveWindows: windows, liveState,
      lastVodId: vod.recording ? pilot.lastVodId : vod.uuid,
      ...(vod.recording || !vod.startTime ? {} : { lastVodAt: vod.startTime }),
      lastError: picks.length > 0 && produced === 0 ? "Live clips failed to render." : null,
      lastResult: produced > 0 ? `Made ${clipsText(produced)} from the last part of the stream (${clipsSoFar} of ${planCap}).` : "Scanned the last part of the stream. Nothing stood out yet.",
    });
    return { ...result, produced, vodId: vod.uuid };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[auto-pilot] pilot ${pilot.id} live pass error:`, message);
    await save({ lastError: message, failCount: pilot.failCount ?? 0 }).catch(() => {});
    return { ...result, error: message };
  }
}

// Transcribe the cut section and keep the segments inside the final trim
// (times stay source-relative, as the renderer expects). Optionally tags
// impactful words with emoji for the animated caption styles.
async function templateSubtitles(videoUrl: string, start: number, end: number, language: string, emoji: boolean): Promise<Subtitle[]> {
  const res = await generateSubtitles({ videoUrl, language });
  let subs: Subtitle[] = (res.segments ?? [])
    .filter((s) => s.end > start && s.start < end)
    .map((s, i) => ({ id: `s${i}`, start: s.start, end: s.end, text: s.text, words: s.words }));
  if (emoji && subs.length > 0) {
    const flat: { seg: number; word: number; text: string }[] = [];
    subs.forEach((s, si) => (s.words ?? []).forEach((w, wi) => flat.push({ seg: si, word: wi, text: w.word })));
    const picks = await pickCaptionEmojis(flat.map((f) => f.text)).catch(() => []);
    subs = subs.map((s) => ({ ...s, words: s.words?.map((w) => ({ ...w })) }));
    for (const p of picks) {
      const f = flat[p.index];
      const w = f && subs[f.seg].words?.[f.word];
      if (w) w.emoji = p.emoji;
    }
  }
  return subs;
}

// After this many failures in a row, stop retrying early (and move past the
// stream that keeps failing).
const MAX_ATTEMPTS = 3;
const RETRY_MIN = [30, 120];

type RunOutcome = {
  note?: string;                                  // what happened, for the pilot's card
  error?: string;                                 // something the user should know about
  done?: { uuid: string; startTime: string };     // this stream is handled
  failed?: boolean;                               // worth another try soon
  /** What to save instead once the retries run out. */
  giveUp?: { name: string } & Pick<RunOutcome, "done" | "patch">;
  retryMin?: number;                              // look again this soon
  pendingClips?: number;                          // top clips left over by a timed-out run
  patch?: Partial<typeof autoPilots.$inferInsert>;
};

/** False when the pilot was deleted, or pointed at another channel, mid-run. */
async function stillSame(pilot: AutoPilot): Promise<AutoPilot | null> {
  const cur = (await db.select().from(autoPilots).where(eq(autoPilots.id, pilot.id)).limit(1))[0];
  return cur && cur.channel === pilot.channel && cur.platform === pilot.platform
    && cur.source === pilot.source && cur.liveMode === pilot.liveMode ? cur : null;
}

// Persist run bookkeeping: what happened, which stream is handled, when to look
// next. Returns the sentence shown to the user.
async function markRun(pilot: AutoPilot, o: RunOutcome): Promise<string> {
  const now = new Date();
  const fails = o.failed ? (pilot.failCount ?? 0) + 1 : 0;
  const retry = o.failed && fails < MAX_ATTEMPTS;
  const gaveUp = o.failed && !retry && o.giveUp ? o.giveUp : null;
  const retryMin = retry ? RETRY_MIN[fails - 1] : o.retryMin;
  const done = o.done ?? gaveUp?.done;
  const error = !o.error ? null
    : retry ? `${o.error} Trying again in ${retryMin! < 60 ? `${retryMin} minutes` : `${retryMin! / 60} hours`}.`
      : gaveUp ? `${o.error} Skipped it after ${MAX_ATTEMPTS} tries.` : o.error;
  const text = error ?? o.note ?? "";

  // The schedule may have been edited while the run was going.
  const cur = await stillSame(pilot);
  if (!cur) return text;
  const regular = nextScanAt(now, cur.cadence, parseJsonArray<number>(cur.days, []), parseJsonArray<string>(cur.postTimes, ["12:00"]), cur.timezone ?? "UTC");
  const soon = retryMin ? new Date(now.getTime() + retryMin * 60_000).toISOString() : null;
  await db.update(autoPilots).set({
    lastRunAt: now.toISOString(),
    nextRunAt: soon && soon < regular ? soon : regular,
    lastError: error,
    lastResult: o.note ?? null,
    failCount: retry ? fails : 0,
    pendingClips: o.pendingClips ?? 0,
    ...(done ? { lastVodId: done.uuid, lastVodAt: done.startTime } : {}),
    ...gaveUp?.patch,
    ...o.patch,
  }).where(eq(autoPilots.id, pilot.id));
  return text;
}

// Columns newer than the first Auto-Pilot release. migrate.ts adds them on
// /api/init, but the cron can reach a new deploy before any page does.
export const AUTO_PILOT_COLUMNS = [
  "last_vod_at TEXT", "last_result TEXT", "fail_count INTEGER DEFAULT 0", "pending_clips INTEGER DEFAULT 0", "running_since TEXT",
];
let columnsReady: Promise<void> | null = null;
export function ensureAutoPilotColumns(): Promise<void> {
  columnsReady ??= (async () => {
    const have = await client.execute("PRAGMA table_info(auto_pilots)");
    const names = new Set(have.rows.map((r) => String((r as unknown as { name: string }).name)));
    if (names.size === 0) return; // no table yet: migrate.ts creates it
    for (const col of AUTO_PILOT_COLUMNS) {
      // Another instance may add it first; that's the outcome we want.
      if (!names.has(col.split(" ")[0])) await client.execute(`ALTER TABLE auto_pilots ADD COLUMN ${col}`).catch(() => {});
    }
  })().catch((err) => { columnsReady = null; throw err; });
  return columnsReady;
}

// ─── Cron entry: run all due pilots ──────────────────────────────────────────

// startBy: don't start another pilot after this (epoch ms); clipBy: the
// per-clip deadline passed down. Pilots not reached stay due for next run.
export async function runDueAutoPilots(
  limit = 3, budget: { startBy?: number; clipBy?: number } = {},
): Promise<RunResult[]> {
  await ensureAutoPilotColumns();

  const nowIso = new Date().toISOString();
  const due = await db
    .select()
    .from(autoPilots)
    .where(and(
      eq(autoPilots.enabled, true),
      or(isNull(autoPilots.nextRunAt), lte(autoPilots.nextRunAt, nowIso)),
    ))
    // Most overdue first, so a pilot skipped for time isn't starved.
    .orderBy(asc(autoPilots.nextRunAt))
    .limit(limit);

  const results: RunResult[] = [];
  for (const pilot of due) {
    if (budget.startBy != null && Date.now() > budget.startBy) break;
    results.push(await runOneAutoPilot(pilot, { deadline: budget.clipBy }));
  }
  return results;
}

// Validate a template from the client (whitelist + the campaign must be the
// user's own). Returns the JSON to store, or null for "no template".
export async function cleanPilotTemplate(userId: number, raw: unknown): Promise<string | null> {
  if (!raw) return null;
  const t = sanitizePilotTemplate(raw);
  if (t.campaignId != null) {
    const [c] = await db.select({ id: campaigns.id }).from(campaigns)
      .where(and(eq(campaigns.id, t.campaignId), eq(campaigns.userId, userId))).limit(1);
    if (!c) delete t.campaignId;
  }
  return Object.keys(t).length ? JSON.stringify(t) : null;
}

/**
 * Validate the accounts a pilot posts to: owned by the user, a platform the
 * scheduler can post video to, no duplicates. `legacyId` covers clients that
 * still send a single targetAccountId.
 */
export async function resolvePilotTargets(userId: number, raw: unknown, legacyId?: unknown): Promise<{ targets: PostTarget[] } | { error: string }> {
  const list = parseTargets(Array.isArray(raw) ? JSON.stringify(raw) : null, Number(legacyId) || null);
  if (list.length === 0) return { error: "Pick at least one account to post clips to." };
  if (Array.isArray(raw) && raw.length > MAX_TARGETS) return { error: `Up to ${MAX_TARGETS} accounts per pilot.` };
  const owned = await db.select().from(accounts)
    .where(and(eq(accounts.userId, userId), inArray(accounts.id, list.map((t) => t.accountId))));
  for (const t of list) {
    const acct = owned.find((a) => a.id === t.accountId);
    if (!acct) return { error: "One of the accounts isn't connected anymore. Reload and pick again." };
    if (acct.isActive === false) return { error: `@${acct.username.replace(/^@/, "")} is disconnected. Reconnect it first, or pick another account.` };
    if (!(VIDEO_PLATFORMS as readonly string[]).includes(acct.platform)) {
      return { error: `Clips can't be posted to ${acct.platform}.` };
    }
  }
  return { targets: list.map((t) => ({ accountId: t.accountId, offsetMin: clampOffset(t.offsetMin) })) };
}

// Per-schedule production stats for the dashboard cards: clips waiting for
// review, scheduled to post, and already posted.
export async function pilotStats(userId: number): Promise<Record<number, { review: number; scheduled: number; posted: number; failed: number }>> {
  const out: Record<number, { review: number; scheduled: number; posted: number; failed: number }> = {};
  try {
    const res = await client.execute({
      sql: `SELECT json_extract(p.metadata, '$.autoPilotId') AS pid, p.status AS status, COUNT(DISTINCT COALESCE(p.group_id, p.id)) AS n
              FROM posts p JOIN accounts a ON a.id = p.account_id
             WHERE a.user_id = ? AND json_extract(p.metadata, '$.source') = 'autopilot'
             GROUP BY pid, status`,
      args: [userId],
    });
    for (const r of res.rows as unknown as { pid: number | null; status: string; n: number }[]) {
      if (r.pid == null) continue;
      const s = (out[Number(r.pid)] ??= { review: 0, scheduled: 0, posted: 0, failed: 0 });
      const n = Number(r.n);
      if (r.status === "draft") s.review += n;
      else if (r.status === "scheduled") s.scheduled += n;
      else if (r.status === "published") s.posted += n;
      else if (r.status === "failed") s.failed += n;
    }
  } catch { /* stats are decorative — never fail the page */ }
  return out;
}

// Used by the create route to seed nextRunAt so a brand-new pilot runs soon.
export function initialNextRun(cadence: string, days: number[], postTimes: string[]): string {
  // Run within the next few minutes on first activation; the engine dedupes via
  // lastVodId so an immediate first run is safe.
  void cadence; void days; void postTimes;
  return new Date(Date.now() + 60_000).toISOString();
}
