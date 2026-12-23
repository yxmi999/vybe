"use client";
// Compose: one post, every platform. Pick accounts, write one caption (or a
// tailored one per platform), set each platform's options, then post now,
// schedule everything for one time, or give each platform its own time.
// Everything goes out through /api/posts/batch as one group.
import React, { useEffect, useMemo, useRef, useState, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Send, Save, X, Upload, Loader2, AlertCircle, CheckCircle2, Film, Hash, Clock, ChevronDown,
  Sparkles, ArrowLeft, Scissors, Zap, CalendarClock, Users, Type as TypeIcon, SlidersHorizontal,
  ImagePlus, RotateCcw, CalendarDays, ListChecks, XCircle,
} from "lucide-react";
import { addMinutes, format, isToday, isTomorrow } from "date-fns";
import EmojiPicker, { insertEmoji } from "@/components/EmojiPicker";
import PageHeader from "@/components/PageHeader";
import AccountTile from "@/components/AccountTile";
import { BrandIcon } from "@/components/BrandIcon";
import { uploadFile as uploadToStorage } from "@/lib/upload-client";
import TikTokPostModal from "@/components/TikTokPostModal";
import { loadEditSession, deleteEditSession } from "@/lib/edit-session";
import { loadComposeDraft, saveComposeDraft } from "@/lib/compose-draft";
import { CAPTION_LIMIT, PLATFORM_LABEL } from "@/lib/post-targets";
import { cn, safeFetch } from "@/lib/utils";

type Account = { id: number; platform: string; username: string; isActive: boolean; needsReconnect?: boolean };
type When = "now" | "schedule" | "custom";
type Result = { postId: number; accountId: number | null; platform: string; status: string | null; scheduledAt: string; errorMessage: string | null };

// crypto.randomUUID only exists on https and localhost.
const newId = (): string => crypto.randomUUID?.()
  ?? "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))).toString(16));

/** Everything worth restoring after a refresh. */
type Draft = {
  requestId: string; editSessionId: string | null;
  selected: number[]; mediaUrls: string[]; content: string; overrides: Record<string, string>; videoTitle: string;
  isShort: boolean; ytTags: string; ytCategory: string; ytPrivacy: "public" | "private" | "unlisted";
  igType: "reel" | "post"; tiktokMode: "inbox" | "direct";
  when: When; scheduledAt: string; customTimes: Record<number, string>;
};
const hasWork = (d: Draft) => !!(d.mediaUrls.length || d.content.trim() || d.videoTitle.trim() || Object.values(d.overrides).some((v) => v.trim()));

const PLATFORM_ORDER = ["youtube", "tiktok", "instagram", "twitter"];
const NO_ANSWER = "No answer from the server, so we can't tell whether this went through. Press the button again to check. It won't post twice.";
const STAGGERS = [15, 30, 60, 120] as const;

function isVideoUrl(url: string) {
  return /\.(mp4|mov|avi|mkv|webm|m4v)(\?|$)/i.test(url);
}
const LOCAL_FMT = "yyyy-MM-dd'T'HH:mm";
const toLocal = (d: Date) => format(d, LOCAL_FMT);
function nextHour() {
  const d = new Date();
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return toLocal(d);
}
function friendlyTime(iso: string | Date) {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "—";
  const day = isToday(d) ? "Today" : isTomorrow(d) ? "Tomorrow" : format(d, "EEE d MMM");
  return `${day} · ${format(d, "HH:mm")}`;
}

// ─── Small building blocks ──────────────────────────────────────────────────

const inputCls =
  "w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 text-sm text-white/85 outline-none focus:border-violet-500/50 focus:bg-white/[0.06] transition-colors placeholder:text-white/40";
const chip = (on: boolean) => cn(
  "rounded-lg text-xs font-medium border transition-colors",
  on ? "bg-violet-600/15 border-violet-500/40 text-white" : "border-white/[0.08] text-white/50 hover:text-white/80 hover:border-white/[0.15]",
);

function Section({ n, icon: Icon, title, hint, aside, done, children }: {
  n: number; icon: React.ElementType; title: string; hint?: React.ReactNode; aside?: React.ReactNode; done?: boolean; children: React.ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-white/[0.07] bg-d0f p-4 sm:p-5">
      <header className="flex items-start gap-3 mb-4">
        <span className={cn(
          "flex items-center justify-center w-7 h-7 rounded-full text-[12px] font-bold border flex-shrink-0",
          done ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-300" : "bg-violet-600/15 border-violet-500/30 text-violet-200",
        )}>
          {done ? <CheckCircle2 size={13} /> : n}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold text-white/90 flex items-center gap-2"><Icon size={14} className="text-white/50" /> {title}</h2>
          {hint && <p className="text-[11px] text-white/50 mt-0.5">{hint}</p>}
        </div>
        {aside}
      </header>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function Label({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between mb-1.5 gap-2">
      <span className="text-[12px] font-medium text-white/60">{children}</span>
      {aside}
    </div>
  );
}

function Toggle({ on, onChange, label, hint }: { on: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
      className="w-full flex items-center justify-between gap-3 rounded-lg border border-white/[0.07] px-3 py-2.5 text-left hover:bg-white/[0.02] transition-colors">
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-white/80">{label}</span>
        {hint && <span className="block text-[11px] text-white/50">{hint}</span>}
      </span>
      <span className={cn("relative w-9 h-5 rounded-full transition-colors shrink-0", on ? "bg-violet-600" : "bg-white/15")}>
        <span className={cn("absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all", on ? "left-[18px]" : "left-0.5")} />
      </span>
    </button>
  );
}

function PlatformPanel({ platform, title, children }: { platform: string; title?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="rounded-xl border border-white/[0.07] overflow-hidden">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
        className="w-full flex items-center justify-between px-3 py-2.5 hover:bg-white/[0.02] transition-colors">
        <span className="flex items-center gap-2 text-[13px] font-semibold text-white/75">
          <BrandIcon platform={platform} size={14} /> {title ?? PLATFORM_LABEL[platform] ?? platform}
        </span>
        <ChevronDown size={15} className={cn("text-white/50 transition-transform", open && "rotate-180")} />
      </button>
      {open && <div className="px-3 pb-3 pt-1 space-y-3 border-t border-white/[0.05]">{children}</div>}
    </div>
  );
}

// ─── Main ───────────────────────────────────────────────────────────────────

function ComposeInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const fileRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const captionRef = useRef<HTMLTextAreaElement>(null);

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [mediaUrls, setMediaUrls] = useState<string[]>([]);
  const [upload, setUpload] = useState<{ name: string; n: number; of: number; percent: number } | null>(null);
  const uploading = !!upload;
  const [dragOver, setDragOver] = useState(false);
  // Restorable editor project handed off by the clip editor (lib/edit-session).
  const [editSessionId, setEditSessionId] = useState<string | null>(null);

  // Caption: one for all, plus optional per-platform overrides.
  const [content, setContent] = useState("");
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [captionTab, setCaptionTab] = useState<string>("all");
  const [hashtagIdeas, setHashtagIdeas] = useState<string[]>([]);
  const [hashtagsLoading, setHashtagsLoading] = useState(false);
  const [hashtagsError, setHashtagsError] = useState("");

  const [videoTitle, setVideoTitle] = useState("");
  const [videoDuration, setVideoDuration] = useState(0);
  const [videoAspect, setVideoAspect] = useState<{ w: number; h: number } | null>(null);

  // Platform options
  const [isShort, setIsShort] = useState(true);
  const [ytTags, setYtTags] = useState("");
  const [ytCategory, setYtCategory] = useState("22");
  const [ytPrivacy, setYtPrivacy] = useState<"public" | "private" | "unlisted">("public");
  const [igType, setIgType] = useState<"reel" | "post">("reel");
  // TikTok: "inbox" = sent as a draft (works with scheduling), "direct" =
  // TikTok's posting screen right now (TikTok requires it for direct posts).
  const [tiktokMode, setTiktokMode] = useState<"inbox" | "direct">("inbox");
  const [tiktokQueue, setTiktokQueue] = useState<number[]>([]);

  // When
  const [when, setWhen] = useState<When>("schedule");
  const [scheduledAt, setScheduledAt] = useState(nextHour);
  const [customTimes, setCustomTimes] = useState<Record<number, string>>({});

  const [saving, setSaving] = useState<null | "post" | "draft">(null);
  const [error, setError] = useState("");
  const [results, setResults] = useState<{ draft: boolean; items: Result[]; repeated?: boolean } | null>(null);

  // ── Autosave ──
  // Sent with the post, so pressing the button again after a lost connection
  // can't publish it a second time.
  const [requestId, setRequestId] = useState(() => newId());
  const [userId, setUserId] = useState<number | null>(null);
  const [restored, setRestored] = useState(false);
  const [otherDraft, setOtherDraft] = useState<Draft | null>(null); // an unfinished post set aside for the video that just arrived
  const draft: Draft = {
    requestId, editSessionId, selected, mediaUrls, content, overrides, videoTitle,
    isShort, ytTags, ytCategory, ytPrivacy, igType, tiktokMode, when, scheduledAt, customTimes,
  };
  const draftJson = JSON.stringify(draft);
  const draftRef = useRef(draft);
  // Restoring sets a video whose metadata then loads; don't let that reset the Shorts choice.
  const keepShortFor = useRef<string | null>(null);

  function applyDraft(d: Draft, keepTime = false) {
    const future = (t: string) => new Date(t).getTime() > new Date().getTime();
    keepShortFor.current = d.mediaUrls.find(isVideoUrl) ?? null;
    setRequestId(d.requestId); setSelected(d.selected); setMediaUrls(d.mediaUrls);
    setEditSessionId(loadEditSession(d.editSessionId) ? d.editSessionId : null);
    setContent(d.content); setOverrides(d.overrides); setVideoTitle(d.videoTitle); setCaptionTab("all");
    setIsShort(d.isShort); setYtTags(d.ytTags); setYtCategory(d.ytCategory); setYtPrivacy(d.ytPrivacy);
    setIgType(d.igType); setTiktokMode(d.tiktokMode); setWhen(d.when);
    if (!keepTime) setScheduledAt(future(d.scheduledAt) ? d.scheduledAt : nextHour());
    setCustomTimes(Object.fromEntries(Object.entries(d.customTimes).filter(([, t]) => future(t))));
  }

  useEffect(() => {
    let stop = false;
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((me) => {
      if (stop || typeof me?.id !== "number") return;
      const saved = loadComposeDraft<Draft>(me.id);
      const params = new URLSearchParams(window.location.search);
      const incoming = params.get("videoUrl");
      if (saved && hasWork(saved)) {
        if (incoming ? saved.mediaUrls.includes(incoming) : !hasWork(draftRef.current)) {
          applyDraft(saved, !!params.get("date"));
          setRestored(true);
        } else setOtherDraft(saved);
      }
      setUserId(me.id); // autosaving starts here, once the old draft is safely read
    }).catch(() => {});
    return () => { stop = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const d = JSON.parse(draftJson) as Draft;
    draftRef.current = d;
    if (userId == null || results) return;
    const save = () => saveComposeDraft(userId, hasWork(d) ? d : null);
    const t = setTimeout(save, 300);
    window.addEventListener("pagehide", save);
    return () => { clearTimeout(t); window.removeEventListener("pagehide", save); };
  }, [draftJson, userId, results]);

  // Leaving now would lose the upload, or hide the result of a post going out.
  const busy = uploading || saving === "post";
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  useEffect(() => {
    safeFetch<Account[]>("/api/accounts", undefined, []).then((data) => {
      setAccounts(data.filter((a) => a.isActive));
      setAccountsLoaded(true);
    });
  }, []);

  useEffect(() => {
    const videoUrl = searchParams.get("videoUrl");
    const titleParam = searchParams.get("videoTitle");
    const dateParam = searchParams.get("date");
    const timeParam = searchParams.get("time");
    const sessionParam = searchParams.get("session");
    if (!videoUrl && !titleParam && !dateParam) return;
    // Defer a tick so these don't run synchronously inside the effect body.
    const t = setTimeout(() => {
      if (sessionParam && loadEditSession(sessionParam)) setEditSessionId(sessionParam);
      if (videoUrl) setMediaUrls([videoUrl]);
      if (titleParam) setVideoTitle(titleParam);
      if (dateParam) setScheduledAt(`${dateParam}T${timeParam ?? "12:00"}`);
    }, 0);
    return () => clearTimeout(t);
  }, [searchParams]);

  const videoUrl = mediaUrls.find(isVideoUrl) ?? null;
  const imageUrls = mediaUrls.filter((u) => !isVideoUrl(u));
  const isVideoMode = !!videoUrl;

  const sortedAccounts = useMemo(
    () => [...accounts].sort((a, b) => PLATFORM_ORDER.indexOf(a.platform) - PLATFORM_ORDER.indexOf(b.platform)),
    [accounts],
  );
  const selectedAccs = sortedAccounts.filter((a) => selected.includes(a.id));
  const selectedPlatforms = [...new Set(selectedAccs.map((a) => a.platform))];
  const has = (p: string) => selectedPlatforms.includes(p);
  const captionFor = (platform: string) => overrides[platform] ?? content;
  // The caption being edited. A tab can outlive its platform being deselected,
  // and with one platform left its own caption is the one that gets posted.
  const only = selectedPlatforms.length === 1 ? selectedPlatforms[0] : null;
  const activeTab = only ? (overrides[only] !== undefined ? only : "all")
    : captionTab !== "all" && selectedPlatforms.includes(captionTab) ? captionTab : "all";

  // Accounts that go through the batch API (TikTok "direct" opens TikTok's own screen instead).
  const batchAccs = selectedAccs.filter((a) => !(a.platform === "tiktok" && tiktokMode === "direct"));
  const directTiktok = selectedAccs.filter((a) => a.platform === "tiktok" && tiktokMode === "direct");

  // ── Per-account problems, shown on the tile and blocking submit ──
  function problemFor(a: Account): string | null {
    if ((a.platform === "youtube" || a.platform === "tiktok") && !videoUrl) return `${PLATFORM_LABEL[a.platform]} needs a video.`;
    if (a.platform === "instagram" && mediaUrls.length === 0) return "Instagram needs a video or an image.";
    const limit = CAPTION_LIMIT[a.platform] ?? 5000;
    if (captionFor(a.platform).length > limit) return `Caption is over ${PLATFORM_LABEL[a.platform]}'s ${limit} characters.`;
    return null;
  }
  const tileNote = (a: Account): string | undefined => {
    if (a.needsReconnect) return "Lost its connection. Reconnect it on the Accounts page before this goes out.";
    const p = problemFor(a);
    if (p) return p;
    if (a.platform === "tiktok") return tiktokMode === "inbox" ? "Goes to your TikTok inbox as a draft — TikTok notifies you to finish posting." : "Opens TikTok's posting screen after the others go out.";
    return undefined;
  };

  function toggleAccount(id: number) {
    setSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  }

  // ── Media ──
  async function addFiles(list: FileList | null | undefined) {
    const files = [...(list ?? [])];
    if (!files.length || uploading) return;
    const skipped: string[] = [];
    const good = files.filter((f) => {
      const why = !/^(image|video)\//.test(f.type) ? "isn't a video or image" : f.size > 500 * 1024 * 1024 ? "is over 500 MB" : "";
      if (why) skipped.push(`${f.name} ${why}.`);
      return !why;
    });
    setError("");
    for (const [i, file] of good.entries()) {
      const progress = (percent: number) => setUpload({ name: file.name, n: i + 1, of: good.length, percent: Math.round(percent) });
      progress(0);
      try {
        const url = await uploadToStorage(file, "media", file.name, progress);
        // One video per post; images can stack.
        setMediaUrls((prev) => isVideoUrl(url) ? [url, ...prev.filter((u) => !isVideoUrl(u))] : [...prev, url]);
      } catch (err) {
        skipped.push(`${file.name} didn't upload: ${err instanceof Error ? err.message : "unknown error"}`);
      }
    }
    setUpload(null);
    if (skipped.length) setError(skipped.join(" "));
    if (fileRef.current) fileRef.current.value = "";
  }
  function removeVideo() {
    setMediaUrls((prev) => prev.filter((u) => !isVideoUrl(u)));
    setVideoDuration(0);
    setVideoAspect(null);
  }

  // Ask Gemini for hashtags — it sees frames from the video (when present)
  // plus the title, the caption written so far, and the target platforms.
  const activeCaption = activeTab === "all" ? content : captionFor(activeTab);
  function setActiveCaption(v: string | ((prev: string) => string)) {
    if (activeTab === "all") setContent(v);
    else setOverrides((o) => ({ ...o, [activeTab]: typeof v === "function" ? v(o[activeTab] ?? content) : v }));
  }
  async function suggestHashtags() {
    if (hashtagsLoading) return;
    setHashtagsLoading(true); setHashtagsError(""); setHashtagIdeas([]);
    try {
      const res = await fetch("/api/clips/ai-title", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "hashtags", videoUrl, title: videoTitle, postText: activeCaption,
          platform: activeTab === "all" ? selectedPlatforms.join(", ") : activeTab,
          duration: videoDuration,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to suggest hashtags");
      const existing = new Set((activeCaption.match(/#[\w]+/g) ?? []).map((t) => t.toLowerCase()));
      const ideas = (data.suggestions ?? []).filter((t: string) => !existing.has(t.toLowerCase()));
      setHashtagIdeas(ideas);
      if (ideas.length === 0) setHashtagsError("No new hashtags came back — try again.");
    } catch (e) {
      setHashtagsError(e instanceof Error ? e.message : "Failed to suggest hashtags");
    } finally {
      setHashtagsLoading(false);
    }
  }
  function appendHashtags(tags: string[]) {
    setActiveCaption((prev) => {
      const sep = prev === "" ? "" : /[\s\n]$/.test(prev) ? "" : prev.includes("#") ? " " : "\n\n";
      return prev + sep + tags.join(" ");
    });
    setHashtagIdeas((prev) => prev.filter((t) => !tags.includes(t)));
  }

  // Reopen the editor: with the saved project (all edits intact) when this
  // browser still has its session, otherwise load the finished video as a new clip.
  function openInEditor() {
    if (editSessionId) { router.push(`/clips?resume=${encodeURIComponent(editSessionId)}`); return; }
    if (!videoUrl) return;
    router.push(`/clips?${new URLSearchParams({ gen: videoUrl, t: videoTitle || "Clip" })}`);
  }

  // ── Timing ──
  const timeFor = (id: number) => customTimes[id] ?? scheduledAt;
  function staggerFrom(step: number) {
    const base = new Date(scheduledAt);
    if (Number.isNaN(base.getTime())) return;
    const next: Record<number, string> = {};
    batchAccs.forEach((a, i) => { next[a.id] = toLocal(addMinutes(base, i * step)); });
    setCustomTimes(next);
  }
  function quickTime(kind: "1h" | "tonight" | "tomorrow") {
    const d = new Date();
    if (kind === "1h") { d.setHours(d.getHours() + 1, 0, 0, 0); }
    else if (kind === "tonight") { if (d.getHours() >= 19) d.setDate(d.getDate() + 1); d.setHours(19, 0, 0, 0); }
    else { d.setDate(d.getDate() + 1); d.setHours(12, 0, 0, 0); }
    setScheduledAt(toLocal(d));
  }
  // The plan shown in the summary: who gets it, when, in order.
  const plan = batchAccs
    .map((a) => ({ a, at: when === "now" ? null : new Date(when === "custom" ? timeFor(a.id) : scheduledAt) }))
    .sort((x, y) => (x.at?.getTime() ?? 0) - (y.at?.getTime() ?? 0));

  // ── Submit ──
  function validate(draft: boolean, now: number): string | null {
    if (uploading) return "Your file is still uploading.";
    if (selectedAccs.length === 0) return "Pick at least one account to post to.";
    if (!content.trim() && !videoTitle.trim() && Object.values(overrides).every((v) => !v.trim()) && mediaUrls.length === 0) return "Write a caption or add media first.";
    if (isVideoMode && !videoTitle.trim() && !content.trim()) return "Add a title or caption for your video.";
    for (const a of selectedAccs) {
      const p = problemFor(a);
      if (p) return `@${a.username.replace(/^@/, "")}: ${p}`;
    }
    if (directTiktok.length && draft) return "TikTok direct posts can't be saved as drafts. Switch TikTok to “Send to drafts”.";
    if (directTiktok.length && when !== "now") return "Posting straight to TikTok happens right away. Switch TikTok to “Send to drafts” to schedule it, or choose “Post now”.";
    if (!draft && when !== "now") {
      for (const a of batchAccs) {
        const t = new Date(when === "custom" ? timeFor(a.id) : scheduledAt);
        if (Number.isNaN(t.getTime())) return `Pick a valid time for @${a.username.replace(/^@/, "")}.`;
        if (t.getTime() < now - 60_000) return `The time for @${a.username.replace(/^@/, "")} is in the past.`;
      }
    }
    return null;
  }

  function metadataFor(a: Account): Record<string, unknown> | undefined {
    const title = videoTitle.trim();
    if (a.platform === "youtube") {
      return { isShort, videoTitle: title || captionFor("youtube").slice(0, 100), tags: ytTags.split(",").map((t) => t.trim()).filter(Boolean), category: ytCategory, privacy: ytPrivacy };
    }
    if (a.platform === "instagram") return { type: igType, videoTitle: title };
    if (a.platform === "tiktok") return { mode: "inbox", videoTitle: title };
    // Other platforms don't take a separate title; keep it so the app can show which video this is.
    return title ? { videoTitle: title } : undefined;
  }

  async function submit(draft: boolean) {
    setError("");
    const problem = validate(draft, new Date().getTime());
    if (problem) { setError(problem); return; }
    setSaving(draft ? "draft" : "post");
    try {
      let items: Result[] = [];
      let repeated = false;
      if (batchAccs.length) {
        const res = await fetch("/api/posts/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId,
            mediaUrls,
            status: draft ? "draft" : "scheduled",
            items: batchAccs.map((a) => ({
              accountId: a.id,
              content: captionFor(a.platform),
              metadata: metadataFor(a),
              // datetime-local is the user's wall clock; send real UTC instants.
              ...(when === "now" && !draft
                ? { publishNow: true }
                : { scheduledAt: new Date(when === "custom" ? timeFor(a.id) : scheduledAt).toISOString() }),
            })),
          }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.error ?? NO_ANSWER);
        items = d.results ?? [];
        repeated = !!d.repeated;
      }
      if (!draft) deleteEditSession(editSessionId);
      if (userId != null) saveComposeDraft(userId, null);
      setResults({ draft: draft || (repeated && items.every((r) => r.status === "draft")), items, repeated });
      // TikTok direct posts: open TikTok's screen for each, one after another.
      if (directTiktok.length) setTiktokQueue(directTiktok.map((a) => a.id));
    } catch (err) {
      setError(err instanceof TypeError ? NO_ANSWER : err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setSaving(null);
    }
  }

  function reset() {
    setResults(null); setSelected([]); setContent(""); setOverrides({}); setCaptionTab("all");
    setMediaUrls([]); setVideoTitle(""); setVideoDuration(0); setVideoAspect(null);
    setCustomTimes({}); setScheduledAt(nextHour()); setWhen("schedule"); setError("");
    setEditSessionId(null); setYtTags(""); setHashtagIdeas([]); setHashtagsError("");
    setRequestId(newId()); setRestored(false); keepShortFor.current = null;
    router.replace("/compose"); // drop ?videoUrl, or a refresh would bring the old video back
  }

  const total = selectedAccs.length;
  const primaryLabel = saving === "post"
    ? (when === "now" ? `Posting to ${total}…` : "Scheduling…")
    : when === "now"
      ? (total > 1 ? `Post to ${total} accounts` : "Post now")
      : (total > 1 ? `Schedule ${batchAccs.length} posts` : "Schedule post");

  // ── Results screen ──
  if (results) {
    return (
      <div className="min-h-full bg-d0a text-white">
        <div className="max-w-2xl mx-auto px-4 sm:px-6 py-10">
          <ResultsView results={results} accounts={accounts} directTiktok={directTiktok}
            onAnother={reset} />
          {tiktokQueue.length > 0 && videoUrl && (
            <TikTokPostModal
              key={tiktokQueue[0]}
              accountId={tiktokQueue[0]}
              videoUrl={videoUrl}
              videoDuration={videoDuration}
              initialTitle={captionFor("tiktok") || videoTitle}
              onClose={() => setTiktokQueue((q) => q.slice(1))}
            />
          )}
        </div>
      </div>
    );
  }

  // ── Blocks ──
  const mediaCard = (
    <div className={cn("space-y-3 rounded-2xl", dragOver && "ring-2 ring-violet-500/60 ring-offset-4 ring-offset-black")}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
      onDrop={(e) => { e.preventDefault(); setDragOver(false); void addFiles(e.dataTransfer.files); }}>
      {videoUrl ? (
        <div className="rounded-2xl overflow-hidden border border-white/[0.08] bg-black shadow-2xl shadow-black/40 keep-dark">
          <video
            src={videoUrl}
            controls
            className="w-full max-h-[460px] object-contain bg-black"
            onLoadedMetadata={(e) => {
              const v = e.target as HTMLVideoElement;
              setVideoDuration(v.duration);
              setVideoAspect({ w: v.videoWidth, h: v.videoHeight });
              // Vertical and short → a Short by default.
              if (keepShortFor.current !== videoUrl) setIsShort(v.videoHeight >= v.videoWidth && v.duration <= 180);
            }}
          />
        </div>
      ) : (
        <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
          className={cn(
            "w-full aspect-[4/5] max-h-[420px] rounded-2xl border-2 border-dashed flex flex-col items-center justify-center gap-3 px-6 text-center transition-colors",
            dragOver ? "border-violet-500/60 bg-violet-500/[0.06]" : "border-white/[0.1] hover:border-violet-500/40 hover:bg-white/[0.02]",
          )}>
          <span className="w-12 h-12 rounded-2xl bg-violet-600/15 border border-violet-500/25 flex items-center justify-center">
            {uploading ? <Loader2 size={20} className="animate-spin text-violet-300" /> : <Upload size={20} className="text-violet-300" />}
          </span>
          <span className="text-sm font-semibold text-white/80">{uploading ? "Uploading…" : "Add a video or images"}</span>
          <span className="text-[11px] text-white/50 leading-relaxed">Drop files here or click to browse. Vertical 9:16 video works everywhere: Shorts, Reels, TikTok and X.</span>
        </button>
      )}

      {upload && (
        <div role="status" className="rounded-xl border border-violet-500/25 bg-violet-500/[0.07] px-3.5 py-3">
          <p className="flex items-center gap-2 text-[12px] text-white/75">
            <Loader2 size={12} className="animate-spin flex-shrink-0" />
            <span className="truncate flex-1">{upload.of > 1 ? `${upload.n} of ${upload.of} · ` : ""}{upload.name}</span>
            {upload.percent > 0 && <span className="tabular-nums">{upload.percent}%</span>}
          </p>
          {upload.percent > 0 && (
            <div className="mt-2 h-1 rounded-full bg-white/10 overflow-hidden"><div className="h-full bg-violet-500 transition-[width]" style={{ width: `${upload.percent}%` }} /></div>
          )}
        </div>
      )}

      {videoUrl && (
        <div className="rounded-2xl border border-white/[0.07] bg-d0f p-3.5">
          <Label aside={<EmojiPicker direction="down" onSelect={(emoji) => insertEmoji(titleRef.current, videoTitle, emoji, setVideoTitle)} />}>
            Video title
          </Label>
          <input ref={titleRef} type="text" value={videoTitle} onChange={(e) => setVideoTitle(e.target.value)}
            placeholder="A title that makes people tap" maxLength={100} className={inputCls} />
          <div className="flex items-center gap-2 mt-2.5 flex-wrap">
            {videoDuration > 0 && (
              <span className="inline-flex items-center gap-1 text-[11px] text-white/55 font-mono">
                <Film size={11} /> {Math.floor(videoDuration / 60)}:{String(Math.floor(videoDuration % 60)).padStart(2, "0")}
              </span>
            )}
            {videoAspect && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-white/45 font-mono">
                {videoAspect.h > videoAspect.w ? "Vertical" : videoAspect.h === videoAspect.w ? "Square" : "Landscape"}
              </span>
            )}
            {videoDuration > 0 && videoDuration <= 180 && videoAspect && videoAspect.h >= videoAspect.w && (
              <span className="text-[10px] bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 px-1.5 py-0.5 rounded font-medium">Shorts &amp; Reels ready</span>
            )}
            <span className="text-[10px] text-white/45 ml-auto tabular-nums">{videoTitle.length}/100</span>
          </div>
        </div>
      )}

      {imageUrls.length > 0 && (
        <div className="rounded-2xl border border-white/[0.07] bg-d0f p-3.5">
          <Label>Images</Label>
          <div className="flex flex-wrap gap-2">
            {imageUrls.map((url) => (
              <div key={url} className="relative group w-16 h-16">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={url} alt="" className="w-16 h-16 object-cover rounded-lg border border-white/[0.08]" />
                <button type="button" aria-label="Remove image" onClick={() => setMediaUrls((prev) => prev.filter((u) => u !== url))}
                  className="absolute -top-1.5 -right-1.5 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center hover-reveal transition-opacity">
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex gap-2">
        {mediaUrls.length > 0 && (
          <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
            className="flex-1 flex items-center justify-center gap-1.5 py-2 text-xs text-white/45 hover:text-white/80 rounded-xl border border-white/[0.08] hover:bg-white/[0.03] transition-colors disabled:opacity-50">
            {uploading ? <Loader2 size={12} className="animate-spin" /> : <ImagePlus size={12} />} {videoUrl ? "Replace / add" : "Add more"}
          </button>
        )}
        {videoUrl && (
          <button type="button" onClick={removeVideo}
            className="flex-1 flex items-center justify-center gap-1.5 py-2 text-xs text-white/50 hover:text-red-400 hover:bg-red-500/10 rounded-xl border border-dashed border-white/[0.08] hover:border-red-500/20 transition-colors">
            <X size={12} /> Remove video
          </button>
        )}
      </div>
    </div>
  );

  const allSelected = sortedAccounts.length > 0 && sortedAccounts.every((a) => selected.includes(a.id));
  const accountsSection = (
    <Section n={1} icon={Users} title="Post to" done={total > 0}
      hint={total > 0 ? `${total} account${total === 1 ? "" : "s"} · ${selectedPlatforms.map((p) => PLATFORM_LABEL[p]).join(", ")}` : "Pick every place this should go."}
      aside={sortedAccounts.length > 1 && (
        <button type="button" onClick={() => setSelected(allSelected ? [] : sortedAccounts.map((a) => a.id))}
          className="text-[11px] font-medium text-violet-300 hover:text-violet-200 px-2 py-1 rounded-md hover:bg-violet-500/10">
          {allSelected ? "Clear" : "Select all"}
        </button>
      )}>
      {!accountsLoaded ? (
        <div className="grid sm:grid-cols-2 gap-2">
          {[0, 1].map((i) => <div key={i} className="h-[58px] rounded-xl bg-white/[0.03] animate-pulse" />)}
        </div>
      ) : sortedAccounts.length === 0 ? (
        <Link href="/accounts" className="flex items-center gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2.5 text-sm text-amber-300 hover:bg-amber-500/10">
          Connect YouTube, Instagram, TikTok or X to start posting →
        </Link>
      ) : (
        <div className="grid sm:grid-cols-2 gap-2">
          {sortedAccounts.map((a) => (
            <AccountTile key={a.id} platform={a.platform} username={a.username} selected={selected.includes(a.id)}
              onToggle={() => toggleAccount(a.id)} note={tileNote(a)}
              format={a.platform === "youtube" ? (isShort ? "Short" : "Video")
                : a.platform === "instagram" ? (igType === "reel" ? "Reel" : "Post")
                  : a.platform === "tiktok" ? (tiktokMode === "inbox" ? "Draft in TikTok" : "Direct post")
                    : videoUrl ? "Video post" : mediaUrls.length ? "Image post" : "Text post"} />
          ))}
        </div>
      )}
    </Section>
  );

  const tabs = ["all", ...selectedPlatforms];
  const captionSection = (
    <Section n={2} icon={TypeIcon} title={isVideoMode ? "Caption" : "Post text"} done={!!content.trim()}
      hint={selectedPlatforms.length > 1 ? "One caption for all, or tailor it per platform." : undefined}>
      {selectedPlatforms.length > 1 && (
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Caption for">
          {tabs.map((t) => {
            const custom = t !== "all" && overrides[t] !== undefined;
            return (
              <button key={t} type="button" role="tab" aria-selected={activeTab === t}
                onClick={() => { setCaptionTab(t); setHashtagIdeas([]); }}
                className={cn(chip(activeTab === t), "flex items-center gap-1.5 px-2.5 py-1.5")}>
                {t === "all" ? "All platforms" : <><BrandIcon platform={t} size={11} /> {PLATFORM_LABEL[t]}</>}
                {custom && <span className="w-1.5 h-1.5 rounded-full bg-violet-400" title="Custom caption" />}
              </button>
            );
          })}
        </div>
      )}
      <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] focus-within:border-violet-500/40 transition-colors">
        <textarea
          ref={captionRef}
          value={activeCaption}
          onChange={(e) => setActiveCaption(e.target.value)}
          placeholder={activeTab !== "all"
            ? `Caption just for ${PLATFORM_LABEL[activeTab]}…`
            : isVideoMode ? "Describe your video, add hashtags…" : "What do you want to share?"}
          rows={isVideoMode ? 5 : 7}
          maxLength={5000}
          aria-label="Caption"
          className="w-full text-white/80 text-sm resize-none outline-none placeholder:text-white/40 bg-transparent px-3.5 pt-3"
        />
        <div className="flex items-center gap-1 px-2 pb-2">
          <button type="button" onClick={suggestHashtags} disabled={hashtagsLoading}
            title="Let AI suggest hashtags from the video, title, and caption"
            className="flex items-center gap-1.5 text-[11px] font-medium text-white/55 hover:text-violet-300 px-2 py-1 rounded-md hover:bg-violet-500/10 disabled:opacity-50 transition-colors">
            {hashtagsLoading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
            {hashtagsLoading ? "Thinking…" : "AI hashtags"}
          </button>
          <EmojiPicker onSelect={(emoji) => insertEmoji(captionRef.current, activeCaption, emoji, (v) => setActiveCaption(v))} />
          {activeTab !== "all" && overrides[activeTab] !== undefined && (
            <button type="button" onClick={() => setOverrides((o) => { const n = { ...o }; delete n[activeTab]; return n; })}
              className="flex items-center gap-1 text-[11px] text-white/50 hover:text-white/70 px-2 py-1 rounded-md hover:bg-white/[0.04]">
              <RotateCcw size={11} /> Use main caption
            </button>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {(activeTab === "all" ? selectedPlatforms : [activeTab]).map((p) => {
              const len = captionFor(p).length;
              const limit = CAPTION_LIMIT[p] ?? 5000;
              return (
                <span key={p} title={`${PLATFORM_LABEL[p]}: ${len} / ${limit}`}
                  className={cn("inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded",
                    len > limit ? "bg-red-500/15 text-red-300" : len > limit * 0.9 ? "bg-amber-500/10 text-amber-300" : "bg-white/[0.05] text-white/50")}>
                  <BrandIcon platform={p} size={9} fill="currentColor" /> {limit - len}
                </span>
              );
            })}
          </div>
        </div>
      </div>
      {hashtagsError && <p className="text-[11px] text-red-400/80 -mt-2">{hashtagsError}</p>}
      {hashtagIdeas.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 -mt-1">
          {hashtagIdeas.map((t) => (
            <button key={t} type="button" onClick={() => appendHashtags([t])} title="Add to caption"
              className="px-2 py-1 rounded-lg bg-violet-500/[0.07] border border-violet-500/15 text-[11px] text-violet-200/70 hover:bg-violet-500/15 hover:border-violet-500/30 hover:text-violet-200 transition-colors">
              {t}
            </button>
          ))}
          <button type="button" onClick={() => appendHashtags(hashtagIdeas)}
            className="px-2 py-1 text-[11px] text-white/50 hover:text-violet-300 font-medium transition-colors flex items-center gap-1">
            <Hash size={10} /> Add all
          </button>
          <button type="button" aria-label="Dismiss suggestions" onClick={() => setHashtagIdeas([])}
            className="px-1.5 py-1 text-[11px] text-white/45 hover:text-white/50 transition-colors"><X size={11} /></button>
        </div>
      )}
    </Section>
  );

  const optionsSection = (has("youtube") || has("tiktok") || has("instagram")) && (
    <Section n={3} icon={SlidersHorizontal} title="Platform settings" hint="Only what each platform needs.">
      {has("youtube") && (
        <PlatformPanel platform="youtube">
          <Toggle on={isShort} onChange={setIsShort} label="Post as a YouTube Short" hint="Vertical video, up to 3 minutes" />
          {isShort && videoAspect && videoAspect.w > videoAspect.h && (
            <div className="flex items-start gap-2 text-xs text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2.5">
              <AlertCircle size={12} className="flex-shrink-0 mt-0.5" />
              <span>This video is landscape ({videoAspect.w}×{videoAspect.h}). Shorts need 9:16 —{" "}
                <button type="button" onClick={openInEditor} className="underline font-medium">reframe it in the editor</button>.</span>
            </div>
          )}
          <div>
            <Label>Tags <span className="text-white/45 font-normal">· comma-separated</span></Label>
            <input type="text" value={ytTags} onChange={(e) => setYtTags(e.target.value)} placeholder="gaming, highlights, clip" className={inputCls} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Category</Label>
              <select value={ytCategory} onChange={(e) => setYtCategory(e.target.value)} className={cn(inputCls, "bg-d0c")}>
                <option value="1">Film &amp; Animation</option>
                <option value="2">Autos &amp; Vehicles</option>
                <option value="10">Music</option>
                <option value="15">Pets &amp; Animals</option>
                <option value="17">Sports</option>
                <option value="19">Travel &amp; Events</option>
                <option value="20">Gaming</option>
                <option value="22">People &amp; Blogs</option>
                <option value="23">Comedy</option>
                <option value="24">Entertainment</option>
                <option value="25">News &amp; Politics</option>
                <option value="26">Howto &amp; Style</option>
                <option value="27">Education</option>
                <option value="28">Science &amp; Technology</option>
              </select>
            </div>
            <div>
              <Label>Visibility</Label>
              <div className="grid grid-cols-3 gap-1">
                {(["public", "unlisted", "private"] as const).map((v) => (
                  <button key={v} type="button" onClick={() => setYtPrivacy(v)} aria-pressed={ytPrivacy === v}
                    className={cn(chip(ytPrivacy === v), "py-2 capitalize")}>{v}</button>
                ))}
              </div>
            </div>
          </div>
        </PlatformPanel>
      )}

      {has("instagram") && (
        <PlatformPanel platform="instagram">
          <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Instagram post type">
            {([["reel", "Reel", "Video in the Reels tab"], ["post", "Post", "Image or carousel"]] as const).map(([v, l, sub]) => (
              <button key={v} type="button" role="radio" aria-checked={igType === v} onClick={() => setIgType(v)}
                className={cn(chip(igType === v), "py-2")}>
                {l}<span className="block text-[9px] opacity-60">{sub}</span>
              </button>
            ))}
          </div>
          {igType === "post" && videoUrl && (
            <p className="text-[11px] text-white/50">Instagram publishes videos as Reels, so this video still goes out as a Reel.</p>
          )}
        </PlatformPanel>
      )}

      {has("tiktok") && (
        <PlatformPanel platform="tiktok">
          <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="How to post to TikTok">
            {([
              ["inbox", "Send to drafts", "Schedule it; finish in the TikTok app"],
              ["direct", "Post directly", "Right now, via TikTok's posting screen"],
            ] as const).map(([v, l, sub]) => (
              <button key={v} type="button" role="radio" aria-checked={tiktokMode === v} onClick={() => setTiktokMode(v)}
                className={cn(chip(tiktokMode === v), "py-2 px-2")}>
                {l}<span className="block text-[9px] opacity-60">{sub}</span>
              </button>
            ))}
          </div>
          <p className="text-[11px] text-white/50 leading-relaxed">
            {tiktokMode === "inbox"
              ? "At the scheduled time the video lands in your TikTok inbox. TikTok sends a notification; open it to add sounds and publish."
              : "TikTok requires its own screen (privacy, comments, disclosure) for direct posts, so it opens after the other platforms go out. Direct posts can't be scheduled."}
          </p>
        </PlatformPanel>
      )}
    </Section>
  );

  const whenSection = (
    <Section n={(has("youtube") || has("tiktok") || has("instagram")) ? 4 : 3} icon={CalendarClock} title="When">
      <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="When to post">
        {([
          ["now", Zap, "Post now", "Everywhere at once"],
          ["schedule", CalendarDays, "Schedule", "Same time for all"],
          ["custom", ListChecks, "Per platform", "Each its own time"],
        ] as const).map(([v, Icon, l, sub]) => (
          <button key={v} type="button" role="radio" aria-checked={when === v} onClick={() => setWhen(v)}
            className={cn("rounded-xl border p-2.5 text-left transition-colors",
              when === v ? "border-violet-500/50 bg-violet-600/10" : "border-white/[0.07] hover:border-white/[0.15]")}>
            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-white/85"><Icon size={13} className={when === v ? "text-violet-300" : "text-white/50"} /> {l}</span>
            <span className="block text-[10.5px] text-white/50 mt-0.5">{sub}</span>
          </button>
        ))}
      </div>

      {when === "schedule" && (
        <div className="space-y-2">
          <input type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)}
            aria-label="Post at" className={cn(inputCls, "[color-scheme:dark] sm:max-w-[260px]")} />
          <div className="flex flex-wrap gap-1.5">
            {([["1h", "In 1 hour"], ["tonight", "Tonight 19:00"], ["tomorrow", "Tomorrow 12:00"]] as const).map(([k, l]) => (
              <button key={k} type="button" onClick={() => quickTime(k)} className={cn(chip(false), "px-2.5 py-1")}>{l}</button>
            ))}
          </div>
        </div>
      )}

      {when === "custom" && (
        batchAccs.length === 0 ? (
          <p className="text-[12px] text-white/50">Pick accounts above to set their times.</p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-white/55 mr-1">Space them out from {friendlyTime(scheduledAt)} by</span>
              {STAGGERS.map((m) => (
                <button key={m} type="button" onClick={() => staggerFrom(m)} className={cn(chip(false), "px-2.5 py-1")}>
                  {m < 60 ? `${m} min` : `${m / 60} h`}
                </button>
              ))}
              <button type="button" onClick={() => setCustomTimes({})} className="text-[11px] text-white/50 hover:text-white/70 px-1.5">Reset</button>
            </div>
            <div className="rounded-xl border border-white/[0.07] divide-y divide-white/[0.05]">
              {batchAccs.map((a) => (
                <div key={a.id} className="flex items-center gap-3 px-3 py-2">
                  <BrandIcon platform={a.platform} size={15} />
                  <span className="text-[13px] text-white/75 truncate flex-1 min-w-0">@{a.username.replace(/^@/, "")}</span>
                  <input type="datetime-local" value={timeFor(a.id)} aria-label={`Time for @${a.username.replace(/^@/, "")}`}
                    onChange={(e) => setCustomTimes((t) => ({ ...t, [a.id]: e.target.value }))}
                    className="bg-white/[0.04] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-[12px] text-white/80 outline-none focus:border-violet-500/50 [color-scheme:dark]" />
                </div>
              ))}
            </div>
          </div>
        )
      )}

      {when === "now" && (
        <p className="text-[11px] text-white/50">Uploads start as soon as you press Post. Videos can take a minute per platform — keep this tab open.</p>
      )}
    </Section>
  );

  // Summary + actions (sticky so the button is always reachable on long forms).
  const summary = (
    <div className="lg:sticky lg:bottom-4 rounded-2xl border border-white/[0.09] bg-d0c/95 backdrop-blur p-4 shadow-2xl shadow-black/40 space-y-3">
      {total > 0 && (
        <div>
          <p className="text-[10px] uppercase tracking-wider font-semibold text-white/50 mb-2 flex items-center gap-1.5"><Clock size={11} /> Going out</p>
          <ol className="flex flex-wrap gap-1.5">
            {plan.map(({ a, at }) => (
              <li key={a.id} className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.03] pl-1.5 pr-2.5 py-1">
                <BrandIcon platform={a.platform} size={11} />
                <span className="text-[11px] text-white/70">{at ? friendlyTime(at) : "Now"}</span>
              </li>
            ))}
            {directTiktok.map((a) => (
              <li key={a.id} className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.03] pl-1.5 pr-2.5 py-1">
                <BrandIcon platform="tiktok" size={11} />
                <span className="text-[11px] text-white/70">Now · TikTok screen</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 text-[13px] text-red-300 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2.5" role="alert">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5" /> {error}
        </div>
      )}
      <div className="flex flex-col-reverse sm:flex-row gap-2">
        <button type="button" onClick={() => submit(true)} disabled={busy || !!saving || total === 0}
          className="flex items-center justify-center gap-2 px-4 py-2.5 bg-white/[0.05] border border-white/[0.08] text-white/65 rounded-xl text-sm font-medium hover:bg-white/[0.08] disabled:opacity-40 transition-colors">
          {saving === "draft" ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save draft
        </button>
        <button type="button" onClick={() => submit(false)} disabled={busy || !!saving || total === 0}
          className="flex-1 flex items-center justify-center gap-2 px-5 py-2.5 bg-violet-600 hover:bg-violet-500 text-white rounded-xl text-sm font-semibold disabled:opacity-40 transition-colors shadow-[0_0_20px_rgba(51,92,186,0.25)] disabled:shadow-none">
          {saving === "post" ? <Loader2 size={14} className="animate-spin" /> : when === "now" ? <Zap size={14} /> : <Send size={14} />}
          {uploading ? "Waiting for the upload…" : total === 0 ? "Pick an account to post" : primaryLabel}
        </button>
      </div>
      {saving === "post" && when === "now" && (
        <p className="text-[11px] text-white/50">Uploading to {batchAccs.length} platform{batchAccs.length === 1 ? "" : "s"} — videos can take a minute. Keep this tab open.</p>
      )}
    </div>
  );

  // ── Render ──
  return (
    <div className="min-h-full bg-d0a text-white">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <PageHeader
          eyebrow={isVideoMode ? "Compose · Video" : "Compose"}
          title={isVideoMode ? "Post your clip everywhere" : "Compose a post"}
          description="One post to YouTube, Instagram, TikTok and X — all at once, or each at its own time."
          actions={isVideoMode && (
            <button type="button" onClick={openInEditor} disabled={!!saving}
              title={editSessionId ? "Reopen the project with all your edits" : "Open this finished video in the editor"}
              className="flex items-center gap-2 px-4 py-2 bg-white/[0.05] border border-white/[0.08] text-white/60 rounded-xl text-sm font-medium hover:bg-white/[0.08] hover:text-white/80 transition-colors disabled:opacity-50">
              {editSessionId ? <ArrowLeft size={14} /> : <Scissors size={14} />}
              {editSessionId ? "Back to editor" : "Edit in editor"}
            </button>
          )}
        />
        <input ref={fileRef} type="file" accept="image/*,video/*" multiple className="hidden"
          onChange={(e) => void addFiles(e.target.files)} />

        {(restored || otherDraft) && (
          <div role="status" className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-white/[0.09] bg-white/[0.03] px-4 py-3 text-[13px] text-white/75">
            <span className="flex-1 min-w-[200px]">
              {otherDraft ? `You have another unfinished post${otherDraft.videoTitle ? `: “${otherDraft.videoTitle}”` : ""}.` : "We kept your unfinished post."}
            </span>
            {otherDraft ? (
              <>
                <button type="button" onClick={() => { applyDraft(otherDraft); setOtherDraft(null); setRestored(true); }} className="font-semibold text-violet-300 hover:text-violet-200">Open it instead</button>
                <button type="button" onClick={() => setOtherDraft(null)} className="text-white/55 hover:text-white">Dismiss</button>
              </>
            ) : (
              <>
                <button type="button" onClick={reset} disabled={busy} className="font-semibold text-violet-300 hover:text-violet-200 disabled:opacity-40">Start fresh</button>
                <button type="button" aria-label="Dismiss" onClick={() => setRestored(false)} className="text-white/55 hover:text-white"><X size={14} /></button>
              </>
            )}
          </div>
        )}

        <div className="grid lg:grid-cols-[300px_minmax(0,1fr)] xl:grid-cols-[340px_minmax(0,1fr)] gap-6 items-start">
          <aside className="lg:sticky lg:top-6">{mediaCard}</aside>
          <div className="min-w-0 space-y-4">
            {accountsSection}
            {captionSection}
            {optionsSection}
            {whenSection}
            {summary}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Results ────────────────────────────────────────────────────────────────

function ResultsView({ results, accounts, directTiktok, onAnother }: {
  results: { draft: boolean; items: Result[]; repeated?: boolean }; accounts: Account[]; directTiktok: Account[]; onAnother: () => void;
}) {
  const failed = results.items.filter((r) => r.status === "failed");
  const ok = results.items.length - failed.length;
  const allGood = failed.length === 0;
  const verb = (r: Result) =>
    r.status === "published" ? (r.platform === "tiktok" ? "Sent to TikTok drafts" : "Posted")
      : r.status === "draft" ? "Saved as draft"
        : r.status === "failed" ? "Failed"
          : r.status === "publishing" ? "Still uploading"
          : `Scheduled · ${friendlyTime(r.scheduledAt)}`;
  return (
    <div className="rounded-3xl border border-white/[0.08] bg-d0f p-6 sm:p-8">
      <div className="flex items-center gap-3 mb-6">
        <span className={cn("w-11 h-11 rounded-2xl flex items-center justify-center border",
          allGood ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-300" : "bg-amber-500/10 border-amber-500/25 text-amber-300")}>
          {allGood ? <CheckCircle2 size={20} /> : <AlertCircle size={20} />}
        </span>
        <div>
          <h1 className="text-xl font-bold tracking-tight">
            {allGood
              ? results.draft ? "Drafts saved" : results.items.some((r) => r.status === "publishing") ? "Still posting" : results.items.some((r) => r.status === "scheduled") ? "You're all scheduled" : "Posted!"
              : `${ok} of ${results.items.length} went through`}
          </h1>
          <p className="text-[13px] text-white/55">
            {results.repeated ? "This had already gone through the first time, so nothing was sent twice."
              : allGood ? "Track everything from the dashboard and calendar." : "Failed posts are kept in your calendar. Open one there to fix it and try again."}
          </p>
        </div>
      </div>

      <ul className="rounded-2xl border border-white/[0.07] divide-y divide-white/[0.05] mb-6">
        {results.items.map((r) => {
          const a = accounts.find((x) => x.id === r.accountId);
          const bad = r.status === "failed";
          return (
            <li key={r.postId} className="flex items-start gap-3 px-4 py-3">
              <span className="mt-0.5"><BrandIcon platform={r.platform} size={16} /></span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-white/80 truncate">@{a?.username ?? "account"}</p>
                {bad && r.errorMessage && <p className="text-[11px] text-red-300/80 mt-0.5 break-words">{r.errorMessage}</p>}
              </div>
              <span className={cn("flex items-center gap-1 text-[11px] font-medium flex-shrink-0",
                bad ? "text-red-300" : r.status === "scheduled" ? "text-violet-300" : "text-emerald-300")}>
                {bad ? <XCircle size={12} /> : <CheckCircle2 size={12} />} {verb(r)}
              </span>
            </li>
          );
        })}
        {directTiktok.map((a) => (
          <li key={`tt-${a.id}`} className="flex items-center gap-3 px-4 py-3">
            <BrandIcon platform="tiktok" size={16} />
            <p className="text-[13px] font-medium text-white/80 truncate flex-1">@{a.username.replace(/^@/, "")}</p>
            <span className="text-[11px] text-white/45">In TikTok&apos;s posting screen</span>
          </li>
        ))}
      </ul>

      <div className="flex flex-col sm:flex-row gap-2">
        <Link href="/dashboard" className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-violet-600 hover:bg-violet-500 text-white rounded-xl text-sm font-semibold transition-colors">
          Go to dashboard
        </Link>
        <Link href="/calendar" className="flex items-center justify-center gap-2 px-4 py-2.5 bg-white/[0.05] border border-white/[0.08] text-white/70 rounded-xl text-sm font-medium hover:bg-white/[0.08]">
          <CalendarDays size={14} /> Calendar
        </Link>
        <button type="button" onClick={onAnother} className="flex items-center justify-center gap-2 px-4 py-2.5 text-white/55 hover:text-white rounded-xl text-sm font-medium">
          Compose another
        </button>
      </div>
    </div>
  );
}

export default function ComposePage() {
  return <Suspense><ComposeInner /></Suspense>;
}
