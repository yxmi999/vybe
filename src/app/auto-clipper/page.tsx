"use client";
import { useState, useEffect, useRef } from "react";
import { BrandIcon } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import {
  Wand2, Search, Loader2, Eye, Clock, Film, ArrowRight, ExternalLink, AlertCircle, Trophy,
  MessageSquare, Radio, ChevronLeft, Flame, Scissors, CalendarPlus, Check, CalendarDays,
  PlayCircle, X, RotateCcw, Trash2, Plus,
} from "lucide-react";
import { formatDistanceToNow, format } from "date-fns";
import { parseJsonResponse } from "@/lib/utils";
import { useStyles, CopyStyleModal, StyleThumb, StyleTags } from "@/app/clips/StyleStudio";
import { listScans, saveScan, updateScan, deleteScan, type SavedScan } from "@/lib/saved-scans";
import KeywordPicker, { MAX_KEYWORDS } from "./KeywordPicker";

type Clip = {
  id: string;
  url: string;
  title: string;
  view_count: number;
  created_at: string;
  thumbnail_url: string;
  duration: number;
  creator_name: string;
};
type ChannelInfo = { id?: number | string; login: string; displayName: string; avatar: string };
type Vod = {
  uuid: string;
  title: string;
  startTime: string;
  durationSec: number;
  views: number;
  thumbnail: string;
};
type Account = { id: number; platform: string; username: string; isActive: boolean };
type Moment = {
  rank: number;
  t: number;
  score: number;
  msgsPer5?: number;          // chat rate (Kick/Twitch, or YouTube chat fallback)
  sampleMessages?: string[];  // example chat lines
  clipRequested?: boolean;    // chat explicitly asked to clip this moment (!clip / "clip it")
  intensity?: number;                  // % of the hottest moment (heatmap or loudness)
  kind?: "replay" | "chat" | "loud";   // which signal produced this moment
  keywordHit?: boolean;        // chat mentioned one of your requested keywords
  keywordMatch?: boolean;      // transcript-confirmed: a keyword was actually said
  matchedKeywords?: string[];  // which requested keywords were confirmed
  chatKeywords?: string[];     // which requested keywords chat used here
  keywordShouted?: boolean;    // a keyword was SCREAMED (voice spike on the word)
  shoutedKeywords?: string[];
  keywordLoudness?: number;    // dB above the streamer's normal level
  viewerClips?: number;        // viewers already clipped this moment (Twitch)
  viewerClipViews?: number;    // …total views on those clips
};

// A moment cut out of the stream. Every cut uses one of the month's clips, so
// finished ones are kept (by the exact window they cover) and never made twice.
type CutResult = { videoUrl: string; title: string; trimStart?: number; trimEnd?: number };
type Cut = { status: "cutting" } | { status: "ready"; result: CutResult } | { status: "error"; error: string };

type ScanData = {
  platform: string;
  info: ChannelInfo | null;
  vod: Vod;
  moments: Moment[];
  note: string;
  keywords: string[];
  clipLen: number | "auto" | "full";
  adj: Record<number, Adjust>;
  cuts: Record<string, CutResult>;
  queued: number[]; // moments already sent to the calendar
};
const scanKey = (platform: string, vod: Vod) => `${platform}:${vod.uuid}`;

// Kick only buckets time as day/week/month/all, so its last option reads
// "All time" (the server maps 90 → all). Twitch takes exact day counts.
const PERIODS: Record<string, { label: string; days: number }[]> = {
  twitch: [
    { label: "24h", days: 1 },
    { label: "7 days", days: 7 },
    { label: "30 days", days: 30 },
    { label: "90 days", days: 90 },
  ],
  kick: [
    { label: "24h", days: 1 },
    { label: "7 days", days: 7 },
    { label: "30 days", days: 30 },
    { label: "All time", days: 90 },
  ],
};
const COUNTS = [5, 10, 20, 50];
// "auto" lets the server pick each clip's length per moment (silence-snapped
// to the natural pause boundaries around the peak) instead of forcing every
// clip in the batch to the same fixed length. "full" skips picking a length at
// all — it cuts the widest window the pipeline supports (5 min) so you trim
// the exact start/end by hand in the editor instead of committing to one up front.
const CLIP_LENGTHS = [30, 60, 90, "auto", "full"] as const;
const FULL_WINDOW_SEC = 300; // hard cap enforced server-side too — see /api/clips/fetch

const PLATFORMS = [
  { id: "kick",    label: "Kick",    ready: true },
  { id: "twitch",  label: "Twitch",  ready: true },
  { id: "youtube", label: "YouTube", ready: true },
  { id: "rumble",  label: "Rumble",  ready: true },
];

const PLATFORM_NAME: Record<string, string> = { kick: "Kick", twitch: "Twitch", youtube: "YouTube", rumble: "Rumble" };

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}
function dur(s: number): string {
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
}
function durLong(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function hms(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}
// YouTube's flat video list sometimes omits the upload date — render nothing
// rather than crash on an Invalid Date.
function ago(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : formatDistanceToNow(d, { addSuffix: true });
}

export default function AutoClipperPage() {
  const [platform, setPlatform] = useState("kick");
  const [mode, setMode] = useState<"top" | "vod">("top");
  const [channel, setChannel] = useState("");
  const [days, setDays] = useState(7);
  const [limit, setLimit] = useState(10);
  const [clipLen, setClipLen] = useState<number | "auto" | "full">("auto");
  // Remembered per browser so a slots streamer's "big win" list sticks around.
  const [keywords, setKeywordsState] = useState<string[]>([]);
  useEffect(() => {
    // After mount (server HTML has no storage); deferred so it isn't a sync setState in the effect.
    const t = setTimeout(() => {
      try {
        const v = JSON.parse(localStorage.getItem("vybe.autoclipper.keywords") ?? "[]");
        if (Array.isArray(v) && v.length) setKeywordsState(v.filter((x) => typeof x === "string").slice(0, MAX_KEYWORDS));
      } catch { /* storage blocked */ }
    }, 0);
    return () => clearTimeout(t);
  }, []);
  function setKeywords(v: string[]) {
    setKeywordsState(v);
    try { localStorage.setItem("vybe.autoclipper.keywords", JSON.stringify(v)); } catch { /* private mode */ }
  }
  // Keywords the last scan ran with (results filter + notes use these, not the live edit).
  const [scannedKeywords, setScannedKeywords] = useState<string[]>([]);
  const [kwFilter, setKwFilter] = useState<"all" | "keyword" | "screamed">("all");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState<ChannelInfo | null>(null);
  const [clips, setClips] = useState<Clip[]>([]);
  const [searched, setSearched] = useState(false);

  const [vods, setVods] = useState<Vod[]>([]);
  const [selectedVod, setSelectedVod] = useState<Vod | null>(null);
  const [moments, setMoments] = useState<Moment[]>([]);
  const [momentNote, setMomentNote] = useState("");
  const [analyzing, setAnalyzing] = useState(false);

  // ── Preview modal: cut the moment's window server-side and play it back
  //    before committing to opening the (separate-tab) editor. ──
  const [previewMoment, setPreviewMoment] = useState<Moment | null>(null);
  // Per-moment hand adjustments to the cut window, in seconds (keyed by moment time):
  // before > 0 starts earlier, after > 0 ends later; negatives tighten it.
  const [adj, setAdj] = useState<Record<number, Adjust>>({});
  const [cuts, setCuts] = useState<Record<string, Cut>>({});
  const cutting = useRef(new Set<string>());
  const [limitedPlan, setLimitedPlan] = useState(false); // on a monthly clip allowance

  // ── Saved scans ──
  const [userId, setUserId] = useState<number | null>(null);
  const [scans, setScans] = useState<SavedScan<ScanData>[]>([]);
  const [scanError, setScanError] = useState("");
  const scanAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (typeof d?.id !== "number") return;
      setUserId(d.id);
      setScans(listScans<ScanData>(d.id));
      // ?scan= opens one straight from the dashboard.
      const wanted = new URLSearchParams(window.location.search).get("scan");
      if (!wanted) return;
      openScan(wanted, d.id);
      window.history.replaceState(null, "", "/auto-clipper");
    }).catch(() => {});
    fetch("/api/clips/usage").then((r) => (r.ok ? r.json() : null))
      .then((d) => setLimitedPlan(typeof d?.limit === "number")).catch(() => {});
    return () => scanAbort.current?.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── "Schedule a week" batch: cut + render the top moments and spread them
  //    across the calendar in one go. ──
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [weekOpen, setWeekOpen] = useState(false);
  const [weekAccountId, setWeekAccountId] = useState<number | null>(null);
  const [weekCount, setWeekCount] = useState(5);
  const [weekStart, setWeekStart] = useState(() => format(new Date(), "yyyy-MM-dd"));
  const [weekTime, setWeekTime] = useState("12:00");
  const [weekSchedule, setWeekSchedule] = useState(false); // false = save as drafts
  const [scheduling, setScheduling] = useState(false);
  const [weekResult, setWeekResult] = useState<{ produced: number; failed: number; status: string } | null>(null);
  const [weekError, setWeekError] = useState("");
  const [picked, setPicked] = useState<number[] | null>(null); // hand-picked moments; null = the top ones
  const [queued, setQueued] = useState<number[]>([]);
  // Editing style for the batch ("" = plain crop). Defaults to the streamer preset.
  const styles = useStyles();
  const [weekStyleRef, setWeekStyleRef] = useState("builtin:hype");
  const [copyStyleOpen, setCopyStyleOpen] = useState(false);
  const weekStyle = [...styles.builtin, ...styles.saved].find((s) => s.ref === weekStyleRef) ?? null;

  useEffect(() => {
    fetch("/api/accounts").then((r) => (r.ok ? r.json() : [])).then((data: Account[]) => {
      const active = (Array.isArray(data) ? data : []).filter((a) => a.isActive);
      setAccounts(active);
      setWeekAccountId((id) => id ?? active[0]?.id ?? null);
    }).catch(() => {});
  }, []);

  // Only Kick/Twitch have a "top clips" API. YouTube and Rumble are scan-only,
  // so they're always in VOD mode and the top/VOD toggle is hidden. Rumble has
  // no channel listing either, so it takes a direct video URL.
  const hasTopMode = platform === "kick" || platform === "twitch";
  const isYoutube = platform === "youtube";
  const isRumble = platform === "rumble";
  const scanOnly = isYoutube || isRumble;
  const vodCapable = hasTopMode || scanOnly;
  const vodMode = scanOnly || (vodCapable && mode === "vod");
  const unit = scanOnly ? "video" : "stream";   // singular noun for this platform

  function resetResults() {
    setClips([]); setVods([]); setMoments([]); setMomentNote(""); setSelectedVod(null);
    setInfo(null); setError(""); setSearched(false);
    stopScan(); setPicked(null); setQueued([]); setWeekResult(null); setWeekError(""); setWeekOpen(false);
  }

  function stopScan() {
    scanAbort.current?.abort();
    scanAbort.current = null;
    setAnalyzing(false); setScanError("");
  }

  // Back to the stream list (or the start page), cancelling a running scan.
  function leaveScan() {
    stopScan();
    setSelectedVod(null); setMoments([]); setMomentNote(""); setPicked(null);
    if (userId != null) setScans(listScans<ScanData>(userId));
  }

  // Reopen a finished scan with its adjustments and previews.
  function openScan(id: string, owner = userId) {
    const d = owner == null ? null : listScans<ScanData>(owner).find((x) => x.id === id)?.data;
    if (!d) return;
    stopScan();
    setPlatform(d.platform); setMode("vod"); setError(""); setSearched(false);
    setInfo(d.info); setSelectedVod(d.vod); setMoments(d.moments); setMomentNote(d.note);
    setScannedKeywords(d.keywords); setKwFilter("all"); setClipLen(d.clipLen); setAdj(d.adj);
    setQueued(d.queued); setPicked(null); setWeekCount(5);
    setWeekResult(null); setWeekError(""); setWeekOpen(false);
    setCuts((c) => ({ ...c, ...Object.fromEntries(Object.entries(d.cuts).map(([k, result]) => [k, { status: "ready" as const, result }])) }));
  }

  // Keep the open scan's hand edits saved.
  useEffect(() => {
    if (userId == null || !selectedVod || !moments.length) return;
    updateScan<ScanData>(userId, scanKey(platform, selectedVod), (d) => ({ ...d, clipLen, adj, queued }));
  }, [userId, selectedVod, moments, platform, clipLen, adj, queued]);

  // Rendering a batch happens inside one request, so leaving would hide its result.
  useEffect(() => {
    if (!scheduling) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [scheduling]);

  function switchPlatform(id: string) {
    if (scheduling) return;
    setPlatform(id);
    setMode(id === "youtube" || id === "rumble" ? "vod" : "top");
    resetResults();
  }

  function switchMode(m: "top" | "vod") {
    if (m === mode || scheduling) return;
    setMode(m);
    resetResults();
  }

  // Bumped on every search so a slow, superseded response (e.g. the user
  // clicked another period mid-request) can't overwrite the newer results.
  const searchSeq = useRef(0);

  async function generate(e?: React.FormEvent, opts?: { days?: number; limit?: number }) {
    e?.preventDefault();
    if (!channel.trim() || scheduling) return;
    if (loading && !opts) return;
    const seq = ++searchSeq.current;
    const useDays = opts?.days ?? days;
    const useLimit = opts?.limit ?? limit;
    setLoading(true); resetResults();
    try {
      if (vodMode) {
        const res = await fetch(`/api/auto-clipper/${platform}-vods`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: channel.trim() }),
        });
        const data = await parseJsonResponse(res);
        if (seq !== searchSeq.current) return;
        if (!res.ok) throw new Error(data.error ?? "Failed to load streams");
        setInfo(data.channel);
        setVods(data.vods ?? []);
      } else {
        const res = await fetch(`/api/auto-clipper/${platform}-top`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: channel.trim(), days: useDays, limit: useLimit }),
        });
        const data = await parseJsonResponse(res);
        if (seq !== searchSeq.current) return;
        if (!res.ok) throw new Error(data.error ?? "Failed to load clips");
        setInfo(data.channel);
        setClips(data.clips ?? []);
      }
      setSearched(true);
    } catch (err) {
      if (seq === searchSeq.current) setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      if (seq === searchSeq.current) setLoading(false);
    }
  }

  // Changing the period / count after a top-clips search re-runs it straight
  // away instead of waiting for another "Find clips" click.
  const hasTopResults = !vodMode && (searched || loading) && !!channel.trim();
  function pickDays(d: number) {
    if (d === days) return;
    setDays(d);
    if (hasTopResults) generate(undefined, { days: d });
  }
  function pickLimit(n: number) {
    if (n === limit) return;
    setLimit(n);
    if (hasTopResults) generate(undefined, { limit: n });
  }

  async function scanVod(v: Vod) {
    if (platform === "kick" && !info?.id) {
      setError("Search for this Kick channel again to scan its streams.");
      return;
    }
    stopScan();
    const ctl = new AbortController();
    scanAbort.current = ctl;
    setPicked(null); setQueued([]);
    setSelectedVod(v); setMoments([]); setMomentNote(""); setError(""); setAnalyzing(true); setAdj({});
    try {
      const kw = keywords;
      setScannedKeywords(kw); setKwFilter("all");
      const body =
        platform === "twitch" ? { videoId: v.uuid, durationSec: v.durationSec, count: limit, keywords: kw }
        : platform === "youtube" ? { videoId: v.uuid, durationSec: v.durationSec, count: limit, keywords: kw }
        : platform === "rumble" ? { videoUrl: v.uuid, durationSec: v.durationSec, count: limit, keywords: kw }
        : { channelId: info?.id, startTime: v.startTime, durationSec: v.durationSec, count: limit, keywords: kw, vodRef: v.uuid };
      const res = await fetch(`/api/auto-clipper/${platform}-vod-highlights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      const data = await parseJsonResponse(res);
      if (ctl.signal.aborted) return;
      if (!res.ok) throw new Error(data.error ?? "Failed to scan the VOD");
      const found: Moment[] = data.moments ?? [];
      let note = "";
      setMoments(found);
      setWeekResult(null); setWeekError(""); setWeekOpen(false);
      setWeekCount(Math.min(5, found.length || 5));
      if (data.source === "chat") {
        const coveredMin = Math.round((data.coveredSec ?? 0) / 60);
        note =
          data.partial
            ? `No “most replayed” graph yet, so these come from the live chat — and the stream's so busy we could only scan its first ~${coveredMin} min. Re-scan in a day once YouTube publishes the replay graph for the whole video.`
            : "No “most replayed” graph yet, so these moments come from live-chat spikes instead.";
      } else if (data.source === "loudness") {
        note = "Rumble has no replay graph or chat data, so these are the loudest moments in the audio — laughs, reactions, and big plays.";
      }
      setMomentNote(note);
      if (userId != null && found.length) {
        const id = scanKey(platform, v);
        // A re-scan keeps previews already cut from this stream.
        const cutsSoFar = listScans<ScanData>(userId).find((x) => x.id === id)?.data.cuts ?? {};
        setScans(saveScan<ScanData>(userId, id, {
          platform, info, vod: v, moments: found, note, keywords: kw, clipLen, adj: {}, cuts: cutsSoFar, queued: [],
        }));
        setCuts((c) => ({ ...c, ...Object.fromEntries(Object.entries(cutsSoFar).map(([k, result]) => [k, { status: "ready" as const, result }])) }));
      }
    } catch (err) {
      if (!ctl.signal.aborted) setScanError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      if (scanAbort.current === ctl) { scanAbort.current = null; setAnalyzing(false); }
    }
  }

  // New tab, so the clip/moment list stays intact behind the editor.
  function openInEditor(url: string) {
    window.open(`/clips?url=${encodeURIComponent(url)}`, "_blank", "noopener");
  }

  // Shared by the preview modal: the window (and, for "Auto", the peak offset
  // so the server can silence-snap it) to cut for a given moment. "Auto" cuts
  // a generous 90s window and asks the server to snap it to the nearest
  // natural pause; "full" just hands back the widest window the pipeline
  // supports (5 min) with no snapping, for a fully manual trim in the editor.
  function momentWindow(m: Moment, override?: Adjust) {
    const len = clipLen === "auto" ? 90 : clipLen === "full" ? FULL_WINDOW_SEC : clipLen;
    // Chat reacts a beat after the moment (so lead the peak), but a replay peak
    // *is* the moment, so center the window on it instead.
    const lead = m.kind === "replay" ? 0.5 : 0.55;
    const baseStart = Math.max(0, Math.round(m.t - len * lead));
    const a = override ?? adj[m.t];
    if (!a || (a.before === 0 && a.after === 0)) {
      const peak = clipLen === "auto" ? Math.round(m.t - baseStart) : undefined;
      return { start: baseStart, len, peak, adjusted: false };
    }
    // Hand-adjusted: cut exactly this window (no pause-snapping, which could
    // trim the seconds the user just added back off).
    const vodEnd = selectedVod?.durationSec || Infinity;
    const start = Math.max(0, baseStart - a.before);
    const end = Math.min(vodEnd, Math.max(start + MIN_WINDOW, baseStart + len + a.after));
    return { start, len: Math.round(end - start), peak: undefined, adjusted: true };
  }

  // The adjustment one nudge would produce, or null when it wouldn't change
  // the window or would leave the valid range (10s–5min, inside the stream).
  function nudged(m: Moment, side: "before" | "after", delta: number): Adjust | null {
    const cur = adj[m.t] ?? { before: 0, after: 0 };
    const next = { ...cur, [side]: cur[side] + delta };
    const was = momentWindow(m, cur);
    const w = momentWindow(m, next);
    const changed = w.start !== was.start || w.len !== was.len;
    return changed && w.len >= MIN_WINDOW && w.len <= FULL_WINDOW_SEC ? next : null;
  }
  function nudge(m: Moment, side: "before" | "after", delta: number): Adjust | null {
    const next = nudged(m, side, delta);
    if (next) setAdj((p) => ({ ...p, [m.t]: next }));
    return next;
  }

  function resetWindow(m: Moment) {
    setAdj((p) => { const n = { ...p }; delete n[m.t]; return n; });
  }

  function momentVodUrl(m: Moment): string {
    if (!selectedVod) return "";
    const { start, len, peak } = momentWindow(m);
    const vodUrl =
      platform === "twitch" ? `https://www.twitch.tv/videos/${selectedVod.uuid}`
      : platform === "youtube" ? `https://www.youtube.com/watch?v=${selectedVod.uuid}`
      : platform === "rumble" ? selectedVod.uuid   // already the full Rumble URL
      : `https://kick.com/video/${selectedVod.uuid}`;
    const sep = vodUrl.includes("?") ? "&" : "?";
    const peakParam = peak != null ? `&peak=${peak}` : "";
    return `${vodUrl}${sep}t=${start}&d=${len}${peakParam}`;
  }

  // Cut a moment, once per window. It finishes in the background if the preview
  // is closed, so the clip it used isn't wasted.
  async function cutMoment(m: Moment) {
    const url = momentVodUrl(m);
    if (!url || !selectedVod || cutting.current.has(url) || cuts[url]?.status === "ready") return;
    const id = scanKey(platform, selectedVod);
    cutting.current.add(url);
    setCuts((c) => ({ ...c, [url]: { status: "cutting" } }));
    try {
      const res = await fetch("/api/clips/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error ?? "Could not cut a preview");
      const result: CutResult = { videoUrl: data.videoUrl, title: data.title, trimStart: data.trimStart, trimEnd: data.trimEnd };
      setCuts((c) => ({ ...c, [url]: { status: "ready", result } }));
      if (userId != null) setScans(updateScan<ScanData>(userId, id, (d) => ({ ...d, cuts: { ...d.cuts, [url]: result } })));
    } catch (err) {
      setCuts((c) => ({ ...c, [url]: { status: "error", error: err instanceof Error ? err.message : "Something went wrong" } }));
    } finally {
      cutting.current.delete(url);
    }
  }

  function openPreview(m: Moment) {
    setPreviewMoment(m);
    void cutMoment(m);
  }

  // The stored file is gone (free cuts are deleted after a week).
  function dropCut(m: Moment) {
    const url = momentVodUrl(m);
    setCuts((c) => ({ ...c, [url]: { status: "error", error: "This preview is no longer available. Cut it again to watch it." } }));
    if (userId != null && selectedVod) {
      setScans(updateScan<ScanData>(userId, scanKey(platform, selectedVod), (d) => {
        const rest = { ...d.cuts };
        delete rest[url];
        return { ...d, cuts: rest };
      }));
    }
  }

  const closePreview = () => setPreviewMoment(null);
  useEffect(() => {
    if (!previewMoment) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPreviewMoment(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewMoment]);

  // Open a moment in the editor, handing over its preview when there is one so
  // it isn't cut (and counted) a second time.
  function editMoment(m: Moment) {
    const url = momentVodUrl(m);
    const cut = cuts[url];
    if (cut?.status !== "ready") { openInEditor(url); return; }
    const { videoUrl, title, trimStart, trimEnd } = cut.result;
    const params = new URLSearchParams({ gen: videoUrl, t: title || "Clip" });
    if (trimStart != null && trimEnd != null) {
      params.set("ts", String(trimStart));
      params.set("te", String(trimEnd));
    }
    window.open(`/clips?${params.toString()}`, "_blank", "noopener");
  }

  const unqueued = moments.filter((m) => !queued.includes(m.t));
  const weekMax = Math.min(unqueued.length, MAX_BATCH);
  const batch = picked ? unqueued.filter((m) => picked.includes(m.t)) : unqueued.slice(0, Math.min(weekCount, weekMax));
  function togglePick(m: Moment) {
    const now = batch.map((x) => x.t);
    setPicked(now.includes(m.t) ? now.filter((t) => t !== m.t) : [...now, m.t]);
  }

  // Cut + render the chosen moments and queue them across the calendar in one go.
  async function scheduleWeek() {
    if (!selectedVod || scheduling || !batch.length) return;
    if (!weekAccountId) {
      setWeekError("Connect an account first — clips are queued to an account.");
      return;
    }
    setScheduling(true);
    setWeekError("");
    setWeekResult(null);
    try {
      const res = await fetch("/api/auto-clipper/schedule-vod", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          vodRef: selectedVod.uuid,
          vodTitle: selectedVod.title,
          accountId: weekAccountId ?? undefined,
          moments: batch.map((m) => {
            const w = momentWindow(m);
            return w.adjusted ? { t: m.t, kind: m.kind, start: w.start, len: w.len } : { t: m.t, kind: m.kind };
          }),
          postTimes: [weekTime],
          startDate: weekStart,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          status: weekSchedule ? "scheduled" : "draft",
          clipLen,
          styleRef: weekStyleRef || null,
        }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error ?? "Couldn't schedule these clips");
      setWeekResult({ produced: data.produced ?? 0, failed: data.failed ?? 0, status: data.status ?? "draft" });
      const done = ((data.clips ?? []) as { moment?: number }[]).map((c) => c.moment).filter((t): t is number => t != null);
      setQueued((q) => [...q, ...done]);
      setPicked(null);
    } catch (e) {
      setWeekError(e instanceof Error ? e.message : "Couldn't schedule these clips");
    } finally {
      setScheduling(false);
    }
  }

  const previewCut = previewMoment ? cuts[momentVodUrl(previewMoment)] : undefined;

  return (
    <div className="min-h-full bg-d0a text-white">
      <CopyStyleModal open={copyStyleOpen} onClose={() => setCopyStyleOpen(false)} save={styles.save}
        onSaved={(s) => setWeekStyleRef(s.ref)} />
      <div className="max-w-5xl mx-auto px-4 sm:px-8 py-6 sm:py-8">

        {/* Header */}
        <PageHeader
          eyebrow="Auto-Clipper"
          title="Find your best moments"
          description="Pull a channel's top clips — or scan a stream VOD for clippable moments and queue a week of them."
        />

        {/* Platform tabs */}
        <div className="flex flex-wrap items-center gap-1.5 mb-4">
          {PLATFORMS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => p.ready && switchPlatform(p.id)}
              disabled={!p.ready}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                platform === p.id
                  ? "bg-white/[0.08] text-white/85"
                  : p.ready
                    ? "text-white/40 hover:text-white/65 hover:bg-white/[0.04]"
                    : "text-white/45 cursor-not-allowed"
              }`}
            >
              <BrandIcon platform={p.id} size={13} fill={p.ready ? undefined : "currentColor"} className="flex-shrink-0" />
              {p.label}
              {!p.ready && <span className="text-[9px] text-white/45 bg-white/[0.05] px-1.5 py-px rounded-full">soon</span>}
            </button>
          ))}

          {/* Source toggle — Kick and Twitch support scanning full stream VODs */}
          {hasTopMode && (
            <div className="ml-auto flex rounded-lg overflow-hidden border border-white/[0.08]">
              <button type="button" onClick={() => switchMode("top")}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium transition-colors ${
                  mode === "top" ? "bg-violet-600/25 text-violet-200" : "text-white/55 hover:text-white/60"
                }`}>
                <Trophy size={11} /> Top clips
              </button>
              <button type="button" onClick={() => switchMode("vod")}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium transition-colors ${
                  mode === "vod" ? "bg-violet-600/25 text-violet-200" : "text-white/55 hover:text-white/60"
                }`}>
                <Radio size={11} /> From VOD
              </button>
            </div>
          )}
        </div>

        {/* Controls */}
        <form onSubmit={generate} className="bg-d12 border border-white/[0.06] rounded-2xl p-4 mb-6">
          <div className="flex items-center gap-2 bg-black/30 border border-white/[0.07] rounded-xl px-3 mb-3 focus-within:border-violet-500/40 transition-colors">
            <Search size={14} className="text-white/45 flex-shrink-0" />
            <input
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              placeholder={
                platform === "kick" ? "Kick channel (e.g. xqc or kick.com/xqc)"
                : platform === "youtube" ? "YouTube channel or video URL (e.g. @mkbhd or a youtu.be link)"
                : platform === "rumble" ? "Rumble video URL (e.g. rumble.com/v…-title.html)"
                : "Twitch channel (e.g. xqc or twitch.tv/xqc)"}
              className="flex-1 bg-transparent py-2.5 text-sm text-white/80 placeholder:text-white/45 outline-none"
            />
          </div>

          {/* One row of equal-height controls, top-aligned; help text goes on its own line below. */}
          <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
            {!vodMode && (
              <Field label="Period">
                <Segmented
                  options={(PERIODS[platform] ?? PERIODS.twitch).map((p) => ({ value: p.days, label: p.label }))}
                  value={days} onChange={pickDays} />
              </Field>
            )}

            <Field label="How many">
              <Segmented options={COUNTS.map((c) => ({ value: c, label: String(c) }))}
                value={limit} onChange={(c) => (vodMode ? setLimit(c) : pickLimit(c))} />
            </Field>

            {vodMode && (
              <Field label="Clip length">
                <Segmented
                  options={CLIP_LENGTHS.map((c) => ({ value: c, label: c === "auto" ? "Auto" : c === "full" ? "Full" : `${c}s` }))}
                  value={clipLen} onChange={setClipLen} />
              </Field>
            )}

            {/* Spacer label keeps the button on the same line as the controls. */}
            <Field label={" "} className="ml-auto max-sm:w-full">
              <button
                type="submit"
                disabled={loading || !channel.trim()}
                className="h-9 w-full sm:w-auto flex items-center justify-center gap-2 px-5 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white rounded-lg text-sm font-semibold transition-colors shadow-[0_0_20px_rgba(51,92,186,0.25)] disabled:shadow-none whitespace-nowrap"
              >
                {loading ? <Loader2 size={15} className="animate-spin" /> : <Wand2 size={15} />}
                {loading
                  ? (vodMode ? (scanOnly ? "Loading…" : "Loading streams…") : "Finding clips…")
                  : (vodMode ? (isRumble ? "Find video" : scanOnly ? "Find videos" : "Find streams") : "Find clips")}
              </button>
            </Field>
          </div>

          {vodMode && (
            <div className="mt-4 pt-4 border-t border-white/[0.05]">
              <KeywordPicker value={keywords} onChange={setKeywords} />
            </div>
          )}

          {vodMode && (clipLen === "auto" || clipLen === "full") && (
            <p className="text-[11px] text-white/50 leading-relaxed mt-3 pt-3 border-t border-white/[0.05]">
              {clipLen === "auto"
                ? "Auto: each clip's length is picked per moment, snapped to the nearest natural pause."
                : `Full: cuts a wide ${FULL_WINDOW_SEC / 60}-min window around the moment — trim the exact start/end yourself in the editor.`}
            </p>
          )}
        </form>

        {error && (
          <div className="flex items-start gap-2 mb-6 px-4 py-3 bg-red-500/10 border border-red-500/20 text-red-400 rounded-xl text-sm">
            <AlertCircle size={15} className="flex-shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Results */}
        {loading ? (
          <div className="flex flex-col items-center justify-center py-20 gap-3">
            <Loader2 size={22} className="animate-spin text-violet-400/60" />
            <p className="text-white/50 text-sm">{vodMode ? (scanOnly ? "Loading…" : "Loading recent streams…") : "Pulling the top clips…"}</p>
          </div>
        ) : vodMode && selectedVod ? (
          /* ── VOD mode: scanning / moments for the selected stream ── */
          <>
            <div className="flex items-center gap-3 mb-4">
              <button
                type="button"
                onClick={leaveScan} disabled={scheduling}
                className="disabled:opacity-40 flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px] font-medium text-white/40 hover:text-white/70 hover:bg-white/[0.05] transition-colors"
              >
                <ChevronLeft size={13} /> {analyzing ? "Cancel" : vods.length ? (scanOnly ? "Videos" : "Streams") : "Back"}
              </button>
              {info?.avatar && <img src={info.avatar} alt="" className="w-8 h-8 rounded-full border border-white/[0.08]" />}
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white/80 truncate">{selectedVod.title}</p>
                <p className="text-[11px] text-white/50">
                  {durLong(selectedVod.durationSec)} {unit}{ago(selectedVod.startTime) && ` · ${ago(selectedVod.startTime)}`}
                </p>
              </div>
              {!analyzing && !scanError && (
                <button type="button" onClick={() => scanVod(selectedVod)} disabled={scheduling}
                  className="ml-auto flex-shrink-0 flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12px] font-medium text-white/60 hover:text-white bg-white/[0.05] hover:bg-white/[0.09] disabled:opacity-40 transition-colors">
                  <RotateCcw size={12} /> Scan again
                </button>
              )}
            </div>

            {analyzing ? (
              <div className="flex flex-col items-center justify-center py-20 gap-3">
                <Loader2 size={22} className="animate-spin text-violet-400/60" />
                <p className="text-white/50 text-sm">
                  {isRumble
                    ? "Analyzing the audio for the loudest moments…"
                    : isYoutube
                      ? "Reading the most-replayed graph — or chat replay for a fresh stream…"
                      : "Scanning the chat replay for hype spikes…"}
                </p>
                <p className="text-white/45 text-xs">Long streams can take a minute or two. <Elapsed /></p>
              </div>
            ) : moments.length > 0 ? (
              <>
              {momentNote && (
                <div className="flex items-start gap-2 mb-4 px-3.5 py-2.5 bg-violet-500/[0.07] border border-violet-500/20 text-violet-200/80 rounded-xl text-[11px] leading-relaxed">
                  <Flame size={13} className="flex-shrink-0 mt-0.5 text-violet-400/70" />
                  <span>{momentNote}</span>
                </div>
              )}

              {/* ── Schedule a week: batch-render the top moments onto the calendar ── */}
              <div className="mb-4 bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden">
                <button
                  onClick={() => setWeekOpen((o) => !o)}
                  className="w-full flex items-center gap-2.5 px-4 py-3 text-left hover:bg-white/[0.02] transition-colors"
                >
                  <div className="w-7 h-7 rounded-lg bg-sky-500/15 border border-sky-400/25 flex items-center justify-center flex-shrink-0">
                    <CalendarPlus size={14} className="text-sky-300" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-semibold text-white/85">Schedule a week of clips</p>
                    <p className="text-[11px] text-white/55">Cut &amp; render the top moments and spread them across your calendar — up to 6 at once.</p>
                  </div>
                  <ChevronLeft size={16} className={`text-white/50 flex-shrink-0 transition-transform ${weekOpen ? "-rotate-90" : "rotate-180"}`} />
                </button>

                {weekOpen && (
                  <div className="px-4 pb-4 pt-1 border-t border-white/[0.06] space-y-3.5">
                    {weekResult ? (
                      <div className="flex items-start gap-2.5 px-3.5 py-3 bg-emerald-500/[0.08] border border-emerald-500/25 rounded-xl">
                        <Check size={15} className="flex-shrink-0 mt-0.5 text-emerald-400" />
                        <div className="text-[12px] text-emerald-100/90 leading-relaxed">
                          <p className="font-semibold">
                            {weekResult.produced} clip{weekResult.produced === 1 ? "" : "s"} {weekResult.status === "scheduled" ? "scheduled" : "saved as drafts"}
                            {weekResult.failed > 0 && <span className="text-emerald-200/60 font-normal"> · {weekResult.failed} failed</span>}
                          </p>
                          <a href="/calendar" className="underline hover:text-white">View them on the calendar →</a>
                          {weekMax > 0 && (
                            <button type="button" onClick={() => setWeekResult(null)} className="ml-4 underline hover:text-white">
                              Make more from this {unit}
                            </button>
                          )}
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-3">
                          <label className="block">
                            <span className="text-[10px] font-semibold text-white/55 uppercase tracking-wider">How many</span>
                            <select
                              value={batch.length}
                              onChange={(e) => { setWeekCount(Number(e.target.value)); setPicked(null); }}
                              className="mt-1 w-full bg-d0a border border-white/10 rounded-lg px-2.5 py-2 text-sm text-white/85 focus:border-sky-500/40 outline-none"
                            >
                              {batch.length === 0 && <option value={0}>None picked</option>}
                              {Array.from({ length: weekMax }, (_, i) => i + 1).map((n) => (
                                <option key={n} value={n}>{n} clip{n === 1 ? "" : "s"}</option>
                              ))}
                            </select>
                          </label>
                          <label className="block">
                            <span className="text-[10px] font-semibold text-white/55 uppercase tracking-wider">First clip on</span>
                            <input
                              type="date" value={weekStart} onChange={(e) => setWeekStart(e.target.value)}
                              className="mt-1 w-full bg-d0a border border-white/10 rounded-lg px-2.5 py-2 text-sm text-white/85 focus:border-sky-500/40 outline-none"
                            />
                          </label>
                          <label className="block">
                            <span className="text-[10px] font-semibold text-white/55 uppercase tracking-wider">Post time (daily)</span>
                            <input
                              type="time" value={weekTime} onChange={(e) => setWeekTime(e.target.value)}
                              className="mt-1 w-full bg-d0a border border-white/10 rounded-lg px-2.5 py-2 text-sm text-white/85 focus:border-sky-500/40 outline-none"
                            />
                          </label>
                          <label className="block">
                            <span className="text-[10px] font-semibold text-white/55 uppercase tracking-wider">Account</span>
                            <select
                              value={weekAccountId ?? ""}
                              onChange={(e) => setWeekAccountId(e.target.value ? Number(e.target.value) : null)}
                              className="mt-1 w-full bg-d0a border border-white/10 rounded-lg px-2.5 py-2 text-sm text-white/85 focus:border-sky-500/40 outline-none"
                            >
                              {accounts.length === 0 && <option value="">No accounts connected</option>}
                              {accounts.map((a) => (
                                <option key={a.id} value={a.id}>{PLATFORM_NAME[a.platform] ?? a.platform} · @{a.username.replace(/^@/, "")}</option>
                              ))}
                            </select>
                          </label>
                        </div>

                        <p className="text-[12px] text-white/55">
                          {weekMax === 0 ? `Every moment from this ${unit} is already on your calendar.`
                            : picked ? "Using the moments you picked below." : "Using the top moments. Swap them with the buttons on the cards below."}
                        </p>

                        <div>
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-semibold text-white/55 uppercase tracking-wider">Editing style</span>
                            <button type="button" onClick={() => setCopyStyleOpen(true)}
                              className="text-[10px] text-sky-300/80 hover:text-sky-200 transition-colors">
                              + Copy a style from a clip
                            </button>
                          </div>
                          <select
                            value={weekStyleRef}
                            onChange={(e) => setWeekStyleRef(e.target.value)}
                            className="mt-1 w-full bg-d0a border border-white/10 rounded-lg px-2.5 py-2 text-sm text-white/85 focus:border-sky-500/40 outline-none"
                          >
                            <option value="">Plain cut — vertical crop only, no AI edit</option>
                            <optgroup label="Presets">
                              {styles.builtin.map((s) => <option key={s.ref} value={s.ref}>{s.name}</option>)}
                            </optgroup>
                            {styles.saved.length > 0 && (
                              <optgroup label="Your styles">
                                {styles.saved.map((s) => <option key={s.ref} value={s.ref}>{s.name}</option>)}
                              </optgroup>
                            )}
                          </select>
                          {weekStyle ? (
                            <div className="mt-2 flex gap-2.5 items-start">
                              <StyleThumb style={weekStyle.style} size={34} />
                              <div className="space-y-1 min-w-0">
                                <p className="text-[11px] text-white/45 leading-snug">{weekStyle.style.summary}</p>
                                <StyleTags style={weekStyle.style} />
                              </div>
                            </div>
                          ) : (
                            <p className="mt-1.5 text-[10px] text-white/45">Pick a style to have AI edit every clip — hook-first trim, punch-ins on the beats, animated captions and the style&apos;s look.</p>
                          )}
                        </div>

                        <label className="flex items-center gap-2.5 cursor-pointer select-none">
                          <input
                            type="checkbox" checked={weekSchedule} onChange={(e) => setWeekSchedule(e.target.checked)}
                            className="w-4 h-4 accent-sky-500"
                          />
                          <span className="text-[12px] text-white/65">
                            Schedule them to post automatically <span className="text-white/50">(otherwise saved as drafts to review first)</span>
                          </span>
                        </label>

                        {weekError && (
                          <p className="flex items-center gap-1.5 text-[11px] text-red-400/90"><AlertCircle size={12} /> {weekError}</p>
                        )}

                        <button
                          onClick={scheduleWeek} disabled={scheduling || batch.length === 0 || !weekAccountId}
                          className="w-full flex items-center justify-center gap-2 py-2.5 rounded-lg bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/30 text-sky-100 text-[13px] font-semibold disabled:opacity-50 transition-colors"
                        >
                          {scheduling
                            ? <><Loader2 size={14} className="animate-spin" /> {weekStyle ? "AI-editing" : "Rendering"} {batch.length} clip{batch.length === 1 ? "" : "s"}… this can take {weekStyle ? "a few minutes" : "a minute"}</>
                            : <><CalendarDays size={14} /> {weekSchedule ? "Schedule" : "Save"} {batch.length} clip{batch.length === 1 ? "" : "s"}</>}
                        </button>
                        <p className="text-[10px] text-white/45 leading-relaxed">
                          Each clip is cut at its moment, {weekStyle ? `AI-edited in “${weekStyle.name}”` : "rendered to 9:16"}, and placed one per day from your start date. Open any clip from the calendar to fine-tune before it posts.
                          {clipLen === "full" && " (\"Full\" only applies to the single-clip preview above — batches use Auto-length snapping instead.)"}
                        </p>
                      </>
                    )}
                  </div>
                )}
              </div>

              {scannedKeywords.length > 0 && (() => {
                const hits = moments.filter((m) => m.keywordMatch || m.keywordHit).length;
                const screams = moments.filter((m) => m.keywordShouted).length;
                const tabs = [
                  ["all", `All · ${moments.length}`, moments.length],
                  ["keyword", `Keyword matches · ${hits}`, hits],
                  ["screamed", `📣 Screamed · ${screams}`, screams],
                ] as const;
                return (
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <div className="flex h-8 rounded-lg overflow-hidden border border-white/[0.08] bg-black/20" role="radiogroup" aria-label="Show">
                      {tabs.map(([v, l, n]) => (
                        <button key={v} type="button" role="radio" aria-checked={kwFilter === v}
                          disabled={v !== "all" && n === 0} onClick={() => setKwFilter(v)}
                          className={`px-3 text-[12px] font-medium whitespace-nowrap transition-colors border-l border-white/[0.05] first:border-l-0 disabled:opacity-40 disabled:cursor-not-allowed ${
                            kwFilter === v ? "bg-violet-600/25 text-violet-200" : "text-white/45 hover:text-white/75"}`}>
                          {l}
                        </button>
                      ))}
                    </div>
                    <span className="text-[11px] text-white/50 truncate">Looking for: {scannedKeywords.join(", ")}</span>
                    {hits === 0 && (
                      <p className="w-full text-[11px] text-amber-200/80 bg-amber-500/[0.06] border border-amber-500/20 rounded-lg px-3 py-2 leading-relaxed">
                        No moment matched your keywords, so these are the stream&apos;s best moments overall. Try a pack (e.g. 🎰 Big wins or 👏 Hype emotes),
                        or words chat actually spams — then re-scan.
                      </p>
                    )}
                  </div>
                );
              })()}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {moments.filter((m) => kwFilter === "all" || (kwFilter === "screamed" ? m.keywordShouted : m.keywordMatch || m.keywordHit)).map((m) => (
                  <div key={m.rank} className="bg-d12 border border-white/[0.06] rounded-2xl p-4 hover:border-white/[0.12] transition-colors flex flex-col">
                    <div className="flex items-center gap-2.5 mb-2">
                      {m.rank === 1 ? (
                        <span className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-200 border border-amber-400/30">
                          <Trophy size={9} /> #1
                        </span>
                      ) : (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-white/[0.06] text-white/50">#{m.rank}</span>
                      )}
                      <span className="font-mono text-sm text-white/80 tabular-nums">{hms(m.t)}</span>
                      {m.viewerClips ? (
                        <span className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-sky-500/20 text-sky-200 border border-sky-400/30"
                          title={`Viewers already clipped this moment: ${m.viewerClips} clip${m.viewerClips === 1 ? "" : "s"}, ${(m.viewerClipViews ?? 0).toLocaleString()} views`}>
                          <Eye size={9} /> Viewers clipped · {fmt(m.viewerClipViews ?? 0)}
                        </span>
                      ) : null}
                      {m.clipRequested && (
                        <span className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-violet-500/20 text-violet-200 border border-violet-400/30"
                          title="Chat asked to clip this moment (!clip / “clip it”)">
                          <Scissors size={9} /> Chat said clip
                        </span>
                      )}
                      {m.keywordShouted ? (
                        <span className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-200 border border-amber-400/30"
                          title={`Screamed: ${(m.shoutedKeywords ?? []).join(", ")}${m.keywordLoudness ? ` — ${m.keywordLoudness} dB louder than normal` : ""}`}>
                          📣 Screamed{m.keywordLoudness ? ` +${Math.round(m.keywordLoudness)} dB` : ""}
                        </span>
                      ) : m.keywordMatch ? (
                        <span className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-emerald-500/20 text-emerald-200 border border-emerald-400/30"
                          title={m.matchedKeywords?.length ? `Confirmed said: ${m.matchedKeywords.join(", ")}` : "A requested keyword was confirmed spoken here"}>
                          <Search size={9} /> Keyword match
                        </span>
                      ) : m.keywordHit ? (
                        <span className="flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-white/[0.06] text-white/50 border border-white/[0.08]"
                          title="Chat mentioned a requested keyword">
                          <Search size={9} /> Keyword mentioned
                        </span>
                      ) : null}
                      <span className="ml-auto flex items-center gap-1 text-[11px] text-white/55">
                        <Flame size={11} className="text-violet-400/70" />
                        {m.kind === "replay" ? `${m.intensity ?? 0}% replays`
                          : m.kind === "loud" ? `${m.intensity ?? 0}% volume`
                          : `${(m.msgsPer5 ?? 0) * 12}/min`}
                      </span>
                    </div>
                    {(m.kind === "replay" || m.kind === "loud") ? (
                      <div className="mb-3">
                        <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                          <div className="h-full rounded-full bg-violet-500/70" style={{ width: `${m.intensity ?? 0}%` }} />
                        </div>
                        <p className="mt-1.5 text-[11px] text-white/50">{m.kind === "loud" ? "Loudest moment" : "Most-replayed moment"}</p>
                      </div>
                    ) : (m.sampleMessages?.length ?? 0) > 0 ? (
                      <div className="mb-3 space-y-0.5">
                        {m.sampleMessages!.map((msg, i) => (
                          <p key={i} className="flex items-center gap-1.5 text-[11px] text-white/55 truncate">
                            <MessageSquare size={10} className="flex-shrink-0 text-white/45" />
                            <span className="truncate italic">{msg}</span>
                          </p>
                        ))}
                      </div>
                    ) : null}
                    <WindowAdjuster
                      window={momentWindow(m)} peak={m.t}
                      onNudge={(side, d) => nudge(m, side, d)}
                      canNudge={(side, d) => !!nudged(m, side, d)}
                      onReset={() => resetWindow(m)}
                    />
                    {(() => {
                      const screamed = m.shoutedKeywords ?? [];
                      const said = (m.matchedKeywords ?? []).filter((k) => !screamed.includes(k));
                      const chat = (m.chatKeywords ?? []).filter((k) => !said.includes(k) && !screamed.includes(k));
                      if (!screamed.length && !said.length && !chat.length) return null;
                      return (
                        <div className="mb-3 flex flex-wrap gap-1">
                          {screamed.map((k) => (
                            <span key={`x-${k}`} title="Screamed on stream — a voice spike on the word itself"
                              className="text-[10px] px-1.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-400/30 text-amber-200 font-semibold">📣 {k}</span>
                          ))}
                          {said.map((k) => (
                            <span key={`s-${k}`} title="Said on stream, at normal volume"
                              className="text-[10px] px-1.5 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-400/25 text-emerald-200">🎙 {k}</span>
                          ))}
                          {chat.map((k) => (
                            <span key={`c-${k}`} title="Mentioned in chat"
                              className="text-[10px] px-1.5 py-0.5 rounded-md bg-white/[0.05] border border-white/[0.08] text-white/60">💬 {k}</span>
                          ))}
                        </div>
                      );
                    })()}
                    {queued.includes(m.t) ? (
                      <p className="mb-2 flex items-center gap-1.5 text-[11px] text-emerald-300/90"><Check size={12} /> On your calendar</p>
                    ) : weekOpen && !weekResult && (() => {
                      const on = batch.some((x) => x.t === m.t);
                      return (
                        <button type="button" aria-pressed={on} onClick={() => togglePick(m)}
                          disabled={scheduling || (!on && batch.length >= MAX_BATCH)}
                          className={`mb-2 flex items-center justify-center gap-1.5 py-1.5 rounded-lg border text-[12px] font-medium transition-colors disabled:opacity-40 ${
                            on ? "bg-sky-500/15 border-sky-400/40 text-sky-200" : "border-dashed border-white/15 text-white/55 hover:text-white/85"}`}>
                          {on ? <><Check size={12} /> In this batch</> : <><Plus size={12} /> Add to batch</>}
                        </button>
                      );
                    })()}
                    <div className="mt-auto flex items-center gap-2">
                      <button
                        onClick={() => openPreview(m)}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] text-white/70 text-xs font-semibold transition-colors"
                      >
                        {(() => {
                          const st = cuts[momentVodUrl(m)]?.status;
                          return st === "cutting" ? <><Loader2 size={13} className="animate-spin" /> Cutting…</>
                            : st === "ready" ? <><PlayCircle size={13} className="text-emerald-300" /> Watch</>
                            : <><PlayCircle size={13} /> Preview</>;
                        })()}
                      </button>
                      <button
                        onClick={() => editMoment(m)}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-violet-600/15 hover:bg-violet-600/25 border border-violet-500/25 text-violet-200 text-xs font-semibold transition-colors"
                      >
                        <Film size={13} /> Edit <ArrowRight size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              </>
            ) : (
              <div className="text-center py-16" role={scanError ? "alert" : undefined}>
                <div className="inline-flex p-4 bg-white/[0.03] rounded-2xl mb-4">
                  {scanError ? <AlertCircle size={28} className="text-red-400/70" /> : <Flame size={28} className="text-white/45" />}
                </div>
                <p className="text-white/70 font-medium text-sm mb-1">{scanError ? "The scan didn’t finish" : "No standout moments found"}</p>
                <p className="text-white/50 text-xs max-w-sm mx-auto leading-relaxed">
                  {scanError || `Nothing in this ${unit} stood out from the rest. Try another one, or open it in the editor yourself.`}
                </p>
                <button type="button" onClick={() => scanVod(selectedVod)}
                  className="mt-4 inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-[13px] font-semibold transition-colors">
                  <RotateCcw size={13} /> Try again
                </button>
              </div>
            )}
          </>
        ) : vodMode && vods.length > 0 ? (
          /* ── VOD mode: stream list ── */
          <>
            {info && (
              <div className="flex items-center gap-3 mb-4">
                {info.avatar && <img src={info.avatar} alt="" className="w-8 h-8 rounded-full border border-white/[0.08]" />}
                <div>
                  <p className="text-sm font-semibold text-white/80">{info.displayName}</p>
                  <p className="text-[11px] text-white/50">
                    {isRumble
                      ? "Scan this video's audio for its loudest moments"
                      : `${vods.length} recent ${scanOnly ? "videos" : "streams"} · pick one to scan its ${isYoutube ? "most-replayed graph" : "chat"} for highlights`}
                  </p>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {vods.map((v) => (
                <div key={v.uuid} className="group bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden hover:border-white/[0.12] transition-colors flex flex-col">
                  <div className="relative aspect-video bg-black">
                    {v.thumbnail && <img src={v.thumbnail} alt="" className="w-full h-full object-cover" />}
                    <span className="absolute bottom-2 right-2 text-[9px] font-mono px-1.5 py-0.5 rounded bg-black/70 text-white/70 backdrop-blur-sm">{durLong(v.durationSec)}</span>
                  </div>
                  <div className="p-3 flex flex-col flex-1">
                    <p className="text-[13px] font-medium text-white/80 leading-snug line-clamp-2 mb-1.5">{v.title}</p>
                    <div className="flex items-center gap-3 text-[11px] text-white/50 mb-3">
                      {v.views > 0 && <span className="flex items-center gap-1"><Eye size={11} /> {fmt(v.views)}</span>}
                      {ago(v.startTime) && <span className="flex items-center gap-1"><Clock size={11} /> {ago(v.startTime)}</span>}
                    </div>
                    {scans.some((x) => x.id === scanKey(platform, v)) ? (
                      <div className="mt-auto flex gap-2">
                        <button type="button" onClick={() => openScan(scanKey(platform, v))}
                          className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/25 text-emerald-200 text-xs font-semibold transition-colors">
                          <Check size={13} /> View results
                        </button>
                        <button type="button" onClick={() => scanVod(v)} aria-label="Scan again" title="Scan again"
                          className="px-3 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-white/60 transition-colors">
                          <RotateCcw size={13} />
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => scanVod(v)}
                        className="mt-auto flex items-center justify-center gap-1.5 py-2 rounded-lg bg-violet-600/15 hover:bg-violet-600/25 border border-violet-500/25 text-violet-200 text-xs font-semibold transition-colors"
                      >
                        <Flame size={13} /> Scan for highlights <ArrowRight size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : !vodMode && clips.length > 0 ? (
          <>
            {info && (
              <div className="flex items-center gap-3 mb-4">
                {info.avatar && <img src={info.avatar} alt="" className="w-8 h-8 rounded-full border border-white/[0.08]" />}
                <div>
                  <p className="text-sm font-semibold text-white/80">{info.displayName}</p>
                  <p className="text-[11px] text-white/50">Top {clips.length} clips · {(PERIODS[platform] ?? PERIODS.twitch).find((p) => p.days === days)?.label}</p>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {clips.map((c, i) => (
                <div key={c.id} className="group bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden hover:border-white/[0.12] transition-colors flex flex-col">
                  {/* Thumbnail */}
                  <div className="relative aspect-video bg-black">
                    {c.thumbnail_url && <img src={c.thumbnail_url} alt="" className="w-full h-full object-cover" />}
                    {i === 0 && (
                      <span className="absolute top-2 left-2 flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-200 border border-amber-400/30 backdrop-blur-sm">
                        <Trophy size={9} /> #1
                      </span>
                    )}
                    {i > 0 && (
                      <span className="absolute top-2 left-2 text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-black/60 text-white/60 backdrop-blur-sm">#{i + 1}</span>
                    )}
                    <span className="absolute bottom-2 right-2 text-[9px] font-mono px-1.5 py-0.5 rounded bg-black/70 text-white/70 backdrop-blur-sm">{dur(c.duration)}</span>
                    <a href={c.url} target="_blank" rel="noopener noreferrer"
                      className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/50 text-white/50 hover:text-white hover-reveal transition-all backdrop-blur-sm"
                      title={`Watch on ${PLATFORM_NAME[platform] ?? platform}`}>
                      <ExternalLink size={12} />
                    </a>
                  </div>

                  {/* Body */}
                  <div className="p-3 flex flex-col flex-1">
                    <p className="text-[13px] font-medium text-white/80 leading-snug line-clamp-2 mb-1.5">{c.title || "Untitled clip"}</p>
                    <div className="flex items-center gap-3 text-[11px] text-white/50 mb-3">
                      <span className="flex items-center gap-1"><Eye size={11} /> {fmt(c.view_count)}</span>
                      <span className="flex items-center gap-1"><Clock size={11} /> {formatDistanceToNow(new Date(c.created_at), { addSuffix: true })}</span>
                    </div>
                    <button
                      onClick={() => openInEditor(c.url)}
                      className="mt-auto flex items-center justify-center gap-1.5 py-2 rounded-lg bg-violet-600/15 hover:bg-violet-600/25 border border-violet-500/25 text-violet-200 text-xs font-semibold transition-colors"
                    >
                      <Film size={13} /> Open in editor <ArrowRight size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : searched ? (
          <div className="text-center py-16">
            <div className="inline-flex p-4 bg-white/[0.03] rounded-2xl mb-4">
              <Film size={28} className="text-white/45" />
            </div>
            <p className="text-white/50 font-medium text-sm mb-1">
              {vodMode ? (isRumble ? "Video not found" : scanOnly ? "No videos found" : "No recent streams found") : "No clips found"}
            </p>
            <p className="text-white/45 text-xs">
              {vodMode
                ? (isRumble ? "Double-check the Rumble video URL."
                  : isYoutube ? "Check the channel handle, or paste a video URL directly."
                  : "This channel has no VODs available.")
                : "Try a longer period, or check the channel name."}
            </p>
          </div>
        ) : (
          <>
          {scans.length > 0 && (
            <section className="mb-4" aria-label="Recent scans">
              <h2 className="text-[13px] font-semibold text-white/75 mb-2.5">Recent scans</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {scans.map((x) => (
                  <div key={x.id} className="flex items-center bg-d12 border border-white/[0.06] rounded-xl hover:border-white/[0.14] transition-colors">
                    <button type="button" onClick={() => openScan(x.id)} className="flex-1 min-w-0 flex items-center gap-3 p-2.5 text-left">
                      <span className="w-20 aspect-video rounded-md bg-black overflow-hidden flex-shrink-0">
                        {x.data.vod.thumbnail && <img src={x.data.vod.thumbnail} alt="" className="w-full h-full object-cover" />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium text-white/85 truncate">{x.data.vod.title}</span>
                        <span className="flex items-center gap-1.5 mt-0.5 text-[11px] text-white/50">
                          <BrandIcon platform={x.data.platform} size={11} className="flex-shrink-0" />
                          <span className="truncate">
                            {x.data.info?.displayName ? `${x.data.info.displayName} · ` : ""}{x.data.moments.length} moment{x.data.moments.length === 1 ? "" : "s"} · {formatDistanceToNow(x.savedAt, { addSuffix: true })}
                          </span>
                        </span>
                      </span>
                    </button>
                    <button type="button" aria-label={`Remove scan of ${x.data.vod.title}`} title="Remove"
                      onClick={() => { if (userId != null) setScans(deleteScan<ScanData>(userId, x.id)); }}
                      className="p-2.5 mr-1 rounded-lg text-white/40 hover:text-red-300 transition-colors">
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
          <div className="text-center py-16">
            <div className="inline-flex p-4 bg-white/[0.03] rounded-2xl mb-4">
              <Wand2 size={28} className="text-white/45" />
            </div>
            <p className="text-white/50 font-medium text-sm mb-1">
              {vodMode
                ? (isRumble ? "Scan a video for its loudest moments"
                  : isYoutube ? "Scan a video for its most-replayed moments"
                  : "Scan a stream for clippable moments")
                : "Find a channel's best clips"}
            </p>
            <p className="text-white/45 text-xs">
              {vodMode
                ? (isRumble
                    ? "Paste a Rumble video URL — the loudest moments in the audio mark the highlights."
                    : isYoutube
                      ? "Enter a YouTube channel or paste a video URL — the parts viewers rewound to most mark the highlights."
                      : `Enter a ${PLATFORM_NAME[platform] ?? ""} channel and pick a recent stream — chat spikes mark the highlights.`)
                : `Enter a ${PLATFORM_NAME[platform] ?? "Twitch"} channel, pick a period, and how many you want.`}
            </p>
          </div>
          </>
        )}
      </div>

      {/* ── Preview modal: cut & play the moment before jumping to the editor ── */}
      {previewMoment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm px-4" onClick={closePreview}>
          <div
            role="dialog" aria-modal="true" aria-label="Clip preview"
            className="w-full max-w-lg max-h-[92vh] overflow-y-auto bg-d12 border border-white/[0.08] rounded-2xl shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-4 py-3 border-b border-white/[0.06]">
              <PlayCircle size={15} className="text-violet-400/80" />
              <p className="text-[13px] font-semibold text-white/85 flex-1">
                Preview · {hms(previewMoment.t)}
              </p>
              <button autoFocus aria-label="Close preview" onClick={closePreview} className="p-1 rounded-lg text-white/40 hover:text-white/80 hover:bg-white/[0.06] transition-colors">
                <X size={15} />
              </button>
            </div>

            <div className="p-4">
              {previewCut?.status === "cutting" ? (
                <div className="flex flex-col items-center justify-center py-14 gap-3 text-center">
                  <Loader2 size={20} className="animate-spin text-violet-400/60" />
                  <p className="text-white/60 text-sm">Cutting this moment out of the {unit}… <Elapsed key={momentVodUrl(previewMoment)} /></p>
                  <p className="text-white/45 text-xs">You can close this. It keeps going, and the card will say “Watch” when it’s ready.</p>
                </div>
              ) : previewCut?.status === "ready" ? (
                <>
                  <video
                    key={previewCut.result.videoUrl}
                    src={previewCut.result.videoUrl}
                    controls
                    autoPlay
                    playsInline
                    onError={() => dropCut(previewMoment)}
                    className="w-full rounded-xl bg-black max-h-[52vh]"
                  />
                  {previewCut.result.trimStart != null && previewCut.result.trimEnd != null && (
                    <p className="mt-2.5 text-[11px] text-violet-200/70 flex items-center gap-1.5">
                      <Flame size={11} className="text-violet-400/70" />
                      Snapped to a natural pause: {dur(previewCut.result.trimStart)}–{dur(previewCut.result.trimEnd)} of this window.
                    </p>
                  )}
                </>
              ) : (
                <div className="flex flex-col items-center gap-3 py-8 text-center">
                  {previewCut?.status === "error" ? (
                    <p role="alert" className="flex items-start gap-2 px-3.5 py-2.5 bg-red-500/10 border border-red-500/20 text-red-300 rounded-xl text-[12px] text-left">
                      <AlertCircle size={14} className="flex-shrink-0 mt-0.5" /> {previewCut.error}
                    </p>
                  ) : (
                    <p className="text-white/60 text-sm">You changed the clip window. Cut it when it looks right.</p>
                  )}
                  <button type="button" onClick={() => void cutMoment(previewMoment)}
                    className="h-9 px-4 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-[13px] font-semibold transition-colors">
                    {previewCut?.status === "error" ? "Try again" : "Cut new preview"}
                  </button>
                  {limitedPlan && <p className="text-[11px] text-white/45">A new cut uses 1 of your monthly clips.</p>}
                </div>
              )}

              {previewCut?.status !== "cutting" && (
                <div className="mt-3">
                  <WindowAdjuster
                    window={momentWindow(previewMoment)} peak={previewMoment.t}
                    onNudge={(side, d) => nudge(previewMoment, side, d)}
                    canNudge={(side, d) => !!nudged(previewMoment, side, d)}
                    onReset={() => resetWindow(previewMoment)}
                  />
                </div>
              )}
              {previewCut?.status === "ready" && (
                <div className="flex items-center gap-2 mt-4">
                  <button
                    onClick={closePreview}
                    className="flex-1 py-2.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] text-white/70 text-[13px] font-semibold transition-colors"
                  >
                    Close
                  </button>
                  <button
                    onClick={() => { editMoment(previewMoment); closePreview(); }}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-[13px] font-semibold transition-colors"
                  >
                    <Film size={14} /> Edit this clip <ArrowRight size={13} />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Seconds since it appeared, so a long wait doesn't look frozen.
function Elapsed() {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setSec((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="tabular-nums">{dur(sec)}</span>;
}

// ── Control row building blocks ─────────────────────────────────────────────
function Field({ label, className = "", children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={className}>
      <p className="text-[10px] uppercase tracking-wider text-white/55 font-semibold mb-1.5 h-3.5 leading-[14px]">{label}</p>
      {children}
    </div>
  );
}

function Segmented<T extends string | number>({ options, value, onChange }: {
  options: { value: T; label: string }[]; value: T; onChange: (v: T) => void;
}) {
  return (
    <div className="flex h-9 rounded-lg overflow-hidden border border-white/[0.08] bg-black/20" role="radiogroup">
      {options.map((o) => (
        <button key={String(o.value)} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={`px-3 text-[12px] font-medium tabular-nums transition-colors border-l border-white/[0.05] first:border-l-0 ${
            value === o.value ? "bg-violet-600/25 text-violet-200" : "text-white/40 hover:text-white/70 hover:bg-white/[0.03]"
          }`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

type Adjust = { before: number; after: number };
const MAX_BATCH = 6;     // the server renders at most this many clips per batch
const MIN_WINDOW = 10;   // shortest cut the adjuster allows, seconds
const NUDGE = 15;        // seconds per click

// Start/end controls for one moment's cut window, with a bar showing where
// the detected moment sits inside it.
function WindowAdjuster({ window: w, peak, onNudge, canNudge, onReset }: {
  window: { start: number; len: number; adjusted: boolean };
  peak: number;
  onNudge: (side: "before" | "after", delta: number) => void;
  canNudge: (side: "before" | "after", delta: number) => boolean;
  onReset: () => void;
}) {
  const end = w.start + w.len;
  const peakPct = Math.max(0, Math.min(100, ((peak - w.start) / Math.max(1, w.len)) * 100));
  const btn = "h-7 px-2 rounded-md text-[11px] font-medium tabular-nums text-white/55 hover:text-white bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.07] transition-colors disabled:opacity-30 disabled:pointer-events-none";
  return (
    <div className="mb-3 rounded-xl border border-white/[0.06] bg-black/20 p-2.5">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[10px] uppercase tracking-wider font-semibold text-white/55">Clip window</span>
        <span className="text-[11px] text-white/50 tabular-nums">
          {hms(w.start)} → {hms(end)} · <span className="text-white/75">{Math.round(w.len)}s</span>
          {w.adjusted
            ? <button type="button" onClick={onReset} className="ml-2 text-violet-300/80 hover:text-violet-200">Reset</button>
            : <span className="ml-1.5 text-white/45" title="Trimmed to natural pauses when cut">auto</span>}
        </span>
      </div>
      <div className="relative h-1.5 rounded-full bg-violet-500/25 mb-2.5" aria-hidden>
        <span className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-2.5 h-2.5 rounded-full bg-amber-300 ring-2 ring-black/60"
          style={{ left: `${peakPct}%` }} title="Detected moment" />
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1" role="group" aria-label="Clip start">
          <span className="text-[10px] text-white/50 mr-0.5">Start</span>
          <button type="button" className={btn} disabled={!canNudge("before", NUDGE)} onClick={() => onNudge("before", NUDGE)} title={`Start ${NUDGE}s earlier`}>−{NUDGE}s</button>
          <button type="button" className={btn} disabled={!canNudge("before", -NUDGE)} onClick={() => onNudge("before", -NUDGE)} title={`Start ${NUDGE}s later`}>+{NUDGE}s</button>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Clip end">
          <span className="text-[10px] text-white/50 mr-0.5">End</span>
          <button type="button" className={btn} disabled={!canNudge("after", -NUDGE)} onClick={() => onNudge("after", -NUDGE)} title={`End ${NUDGE}s earlier`}>−{NUDGE}s</button>
          <button type="button" className={btn} disabled={!canNudge("after", NUDGE)} onClick={() => onNudge("after", NUDGE)} title={`End ${NUDGE}s later`}>+{NUDGE}s</button>
        </div>
      </div>
    </div>
  );
}
