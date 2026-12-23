"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Plus, Loader2, Play, Pause, Trash2, AlertCircle, Check, Clock, ArrowUpRight, Sparkles, Lock,
  Pencil, Tv, CalendarClock, Inbox, Send, LayoutGrid, Captions, Wand2, Zap, Eye, Radio, Trophy, X, RefreshCw, Info, Unplug,
} from "lucide-react";
import { format, formatDistanceToNow, isToday, isTomorrow } from "date-fns";
import Worker from "@/components/icons/Worker";
import { parsePilotTemplate } from "@/lib/auto-pilot-template";
import { cn, parseJsonResponse, safeFetch } from "@/lib/utils";
import { BrandIcon } from "@/components/BrandIcon";
import { CAPTION_LIMIT, PLATFORM_LABEL, VIDEO_PLATFORMS, offsetLabel, parseTargets } from "@/lib/post-targets";
import ScheduleBuilder from "./ScheduleBuilder";
import {
  parseJson, scheduleText,
  type Account, type CampaignOption, type Limits, type Pilot,
} from "./types";

type QueueItem = {
  id: number; content: string; url: string | null; platform: string;
  account: { username: string; platform: string }; confidence: number | null; videoTitle: string; createdAt: string;
  viralityScore: number | null; viralityVerdict: string | null; clipRequested?: boolean;
  targets: { postId: number; platform: string; username: string; offsetMin: number; connected: boolean }[];
  autoPilotId: number | null; channel: string | null; clipLength: number | null; streamTitle: string | null;
  /** The pilot's next free post time; null = no set times (live clips, deleted pilot). */
  nextSlot: string | null;
};
type Notice = { tone: "ok" | "info" | "error"; text: string; review?: boolean };
type Decision = { action: "approve" | "reject"; scheduledAt?: string; title?: string; content?: string };
type OutcomeSummary = {
  n: number;
  byAiScore: { label: string; n: number; avgViews: number; medViews: number }[];
  correlations: { signal: string; r: number | null; n: number }[];
};

function localDatetimeValue(d: Date): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

const isBefore = (ms: number, marginMs: number) => ms <= Date.now() + marginMs;

/** "today at 18:00", "tomorrow at 18:00", "Fri 9 Jan at 18:00" */
function whenText(iso: string): string {
  const d = new Date(iso);
  const day = isToday(d) ? "today" : isTomorrow(d) ? "tomorrow" : format(d, "EEE d MMM");
  return `${day} at ${format(d, "HH:mm")}`;
}

// Channel avatar/name for a schedule card (one lookup per channel, cached).
const channelCache = new Map<string, Promise<{ displayName: string; avatar: string } | null>>();
function useChannelBadge(login: string, platform: string) {
  const [info, setInfo] = useState<{ displayName: string; avatar: string } | null>(null);
  useEffect(() => {
    let alive = true;
    const key = `${platform}:${login}`;
    let p = channelCache.get(key);
    if (!p) {
      p = fetch(`/api/auto-pilot/channel?platform=${platform}&login=${encodeURIComponent(login)}`)
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      channelCache.set(key, p);
    }
    p.then((d) => { if (alive && d) setInfo({ displayName: d.displayName, avatar: d.avatar }); });
    return () => { alive = false; };
  }, [login, platform]);
  return info;
}

export default function AutoPilotPage() {
  const [loading, setLoading] = useState(true);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [used, setUsed] = useState(0);
  const [pilots, setPilots] = useState<Pilot[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignOption[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [outcomes, setOutcomes] = useState<OutcomeSummary | null>(null);
  const [tab, setTab] = useState<"schedules" | "review">("schedules");
  const [building, setBuilding] = useState<"new" | number | null>(null);
  const [loadError, setLoadError] = useState(false);
  // Everything in progress ("run-3", "q-12"…): several can be at once.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [approvingAll, setApprovingAll] = useState(false);

  const load = useCallback(() => Promise.all([
    safeFetch<{ limits: Limits; used?: number; pilots?: Pilot[] } | null>("/api/auto-pilot", undefined, null).then((ap) => {
      // Keep what's on screen when a refresh fails; only an empty page needs the error.
      if (ap) { setLimits(ap.limits); setUsed(ap.used ?? 0); setPilots(ap.pilots ?? []); }
      setLoadError(!ap);
      setLoading(false);
    }),
    safeFetch<Account[] | null>("/api/accounts", undefined, null).then((a) => { if (Array.isArray(a)) setAccounts(a); }),
    safeFetch<{ items?: QueueItem[] } | null>("/api/auto-pilot/queue", undefined, null).then((q) => { if (q?.items) setQueue(q.items); }),
    safeFetch<{ summary?: OutcomeSummary } | null>("/api/auto-pilot/outcomes", undefined, null).then((o) => { if (o) setOutcomes(o.summary ?? null); }),
    safeFetch<CampaignOption[] | null>("/api/campaigns", undefined, null).then((c) => { if (Array.isArray(c)) setCampaigns(c); }),
  ]), []);

  useEffect(() => {
    load();
    // /auto-pilot?tab=review opens the queue directly.
    if (new URLSearchParams(window.location.search).get("tab") === "review") Promise.resolve().then(() => setTab("review"));
  }, [load]);

  // Pilots work on their own schedule: catch up when the tab gets focus, and
  // keep watching while one is clipping.
  const anyRunning = pilots.some((p) => p.running) || [...busy].some((k) => k.startsWith("run-"));
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    const t = anyRunning ? setInterval(load, 10_000) : undefined;
    return () => { window.removeEventListener("focus", onFocus); clearInterval(t); };
  }, [anyRunning, load]);

  // Accounts a clip can be auto-posted to (video platforms, still connected).
  const videoAccounts = accounts.filter((a) => a.isActive !== false && (VIDEO_PLATFORMS as readonly string[]).includes(a.platform));
  const activeCount = pilots.filter((p) => p.enabled).length;
  const atCap = !!limits && activeCount >= limits.maxAutoPilots;

  /** Call the API, reload, and return its answer; problems end up in the notice. */
  async function act<T>(key: string, url: string, init: RequestInit, failed: string): Promise<T | null> {
    setBusy((b) => new Set(b).add(key));
    let data: T | null = null;
    try {
      const res = await fetch(url, init);
      const body = await parseJsonResponse(res);
      if (res.ok) data = body;
      else setNotice({ tone: "error", text: body.error ?? failed });
    } catch {
      setNotice({ tone: "error", text: `${failed} Check your connection and try again.` });
    }
    await load();
    setBusy((b) => { const n = new Set(b); n.delete(key); return n; });
    return data;
  }
  const send = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  async function runNow(p: Pilot) {
    setNotice(null);
    const d = await act<{ result: { produced: number; note?: string; error?: string } }>(
      `run-${p.id}`, `/api/auto-pilot/${p.id}/run-now`, { method: "POST" }, "The run didn't finish. The pilot's card shows how far it got.");
    if (!d) return;
    const { produced, note, error } = d.result;
    setNotice({ tone: error ? "error" : produced > 0 ? "ok" : "info", text: `${p.channel}: ${note || "Done."}`, review: produced > 0 && /review/.test(note ?? "") });
  }
  const toggle = (p: Pilot) => act(`toggle-${p.id}`, `/api/auto-pilot/${p.id}`, send("PATCH", { enabled: !p.enabled }), "Couldn't change the pilot.");
  const remove = (id: number) => act(`del-${id}`, `/api/auto-pilot/${id}`, { method: "DELETE" }, "Couldn't delete the pilot.");
  async function decide(item: QueueItem, decision: Decision) {
    const d = await act<{ scheduledAt?: string }>(`q-${item.id}`, `/api/auto-pilot/queue/${item.id}`, send("POST", decision), "Couldn't save that.");
    if (d && decision.action === "approve" && d.scheduledAt) {
      const now = isBefore(Date.parse(d.scheduledAt), 60_000);
      setNotice({ tone: "ok", text: `“${decision.title || item.videoTitle}” ${now ? "goes out in the next few minutes" : `goes out ${whenText(d.scheduledAt)}`}.` });
    }
    return !!d;
  }
  // One after the other: each takes the next free post time.
  async function approveAll() {
    setApprovingAll(true);
    let n = 0;
    for (const item of queue) {
      const res = await fetch(`/api/auto-pilot/queue/${item.id}`, send("POST", { action: "approve" })).catch(() => null);
      if (!res?.ok) break;
      n++;
    }
    await load();
    setApprovingAll(false);
    setNotice(n === queue.length
      ? { tone: "ok", text: `Approved ${n} clips. They go out at your next free post times.` }
      : { tone: "error", text: `Approved ${n} of ${queue.length} clips, then something went wrong. The rest are still here.` });
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-d0a flex items-center justify-center">
        <Loader2 className="animate-spin text-white/30" size={28} />
      </div>
    );
  }

  if (!limits) {
    return (
      <div className="min-h-screen bg-d0a text-white flex flex-col items-center justify-center gap-4 px-6 text-center">
        <AlertCircle size={26} className="text-amber-300" />
        <p className="text-sm text-white/60">Your pilots couldn&apos;t be loaded. They keep running in the meantime.</p>
        <button onClick={() => { setLoading(true); load(); }}
          className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.06] hover:bg-white/[0.1] px-4 py-2 text-sm font-semibold"><RefreshCw size={14} /> Try again</button>
      </div>
    );
  }

  // ── Locked (free plan) ──
  if (limits && !limits.autoPilotEnabled) {
    return (
      <div className="min-h-screen bg-d0a text-white">
        <div className="max-w-2xl mx-auto px-4 sm:px-8 py-20">
          <div className="relative overflow-hidden rounded-3xl border border-violet-500/15 bg-violet-500/[0.04] p-8 sm:p-12 text-center">
            <Stars />
            <div className="relative w-16 h-16 rounded-2xl bg-violet-600/15 border border-violet-500/25 flex items-center justify-center mx-auto mb-6">
              <Worker size={30} className="text-violet-300" />
              <span className="absolute -bottom-1.5 -right-1.5 w-6 h-6 rounded-full bg-d0a border border-violet-500/30 flex items-center justify-center">
                <Lock size={11} className="text-violet-300" />
              </span>
            </div>
            <h1 className="relative text-2xl sm:text-3xl font-extrabold tracking-tight mb-3">Auto-Pilot is a paid feature</h1>
            <p className="relative text-white/45 text-sm sm:text-base max-w-md mx-auto mb-8">
              Pick a creator and a schedule — Vybe watches their streams, clips the best moments,
              edits them in your style, and posts (or queues them for review) on autopilot.
            </p>
            <Link href="/billing"
              className="relative inline-flex items-center gap-2 bg-violet-600 hover:bg-violet-500 text-white font-semibold px-6 py-3 rounded-xl transition-colors text-sm">
              See plans <ArrowUpRight size={15} />
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const pct = limits ? Math.min(100, Math.round((used / Math.max(1, limits.autoClipsPerMonth)) * 100)) : 0;

  return (
    <div className="min-h-screen bg-d0a text-white">
      <div className="max-w-6xl mx-auto px-4 sm:px-8 py-8 sm:py-10">
        {/* Header */}
        <header className="relative overflow-hidden rounded-3xl border border-white/[0.07] bg-gradient-to-br from-violet-600/[0.10] via-d0e to-d0b p-5 sm:p-7 mb-6">
          <Stars />
          <div className="relative flex flex-col sm:flex-row sm:items-center gap-5">
            <div className="flex items-center gap-4 flex-1 min-w-0">
              <span className="flex items-center justify-center w-14 h-14 rounded-2xl bg-violet-600/15 border border-violet-500/25 flex-shrink-0">
                <Worker size={28} className="text-violet-300" />
              </span>
              <div className="min-w-0">
                <p className="cue text-violet-300/80">Auto-Pilot</p>
                <h1 className="font-display text-2xl sm:text-3xl font-extrabold tracking-tight">Hands-off clipping</h1>
                <p className="text-sm text-white/45 mt-0.5">Watch a creator, auto-clip every stream, post everywhere on your schedule.</p>
              </div>
            </div>
            {limits && (
              <div className="grid grid-cols-2 gap-3 sm:w-[300px]">
                <div className="rounded-2xl border border-white/[0.07] bg-black/30 p-3">
                  <p className="text-[10px] uppercase tracking-wider font-semibold text-white/35">Clips this month</p>
                  <p className="mt-1 text-lg font-bold tabular-nums">{used}<span className="text-white/30 text-sm font-medium"> / {limits.autoClipsPerMonth}</span></p>
                  <div className="mt-2 h-1.5 rounded-full bg-white/[0.06] overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Monthly auto-clip usage">
                    <div className={cn("h-full rounded-full", pct >= 90 ? "bg-amber-400" : "bg-gradient-to-r from-violet-500 to-fuchsia-400")} style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <div className="rounded-2xl border border-white/[0.07] bg-black/30 p-3">
                  <p className="text-[10px] uppercase tracking-wider font-semibold text-white/35">Active pilots</p>
                  <p className="mt-1 text-lg font-bold tabular-nums">{activeCount}<span className="text-white/30 text-sm font-medium"> / {limits.maxAutoPilots}</span></p>
                  <p className="mt-1.5 text-[10px] text-white/30">{limits.maxClipsPerRun} clips max per stream</p>
                </div>
              </div>
            )}
          </div>
        </header>

        {loadError && (
          <p className="mb-4 flex items-center gap-2 text-[12px] text-amber-200/80" role="status"><AlertCircle size={13} /> Couldn&apos;t refresh. What you see may be a little old.</p>
        )}
        {notice && (
          <div role={notice.tone === "error" ? "alert" : "status"} className={cn("mb-4 flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px]",
            notice.tone === "error" ? "border-rose-500/25 bg-rose-500/[0.08] text-rose-200"
              : notice.tone === "ok" ? "border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-100" : "border-white/10 bg-white/[0.04] text-white/75")}>
            {notice.tone === "error" ? <AlertCircle size={15} className="mt-0.5 shrink-0" /> : notice.tone === "ok" ? <Check size={15} className="mt-0.5 shrink-0" /> : <Info size={15} className="mt-0.5 shrink-0" />}
            <p className="flex-1 min-w-0 break-words">{notice.text}
              {notice.review && <button onClick={() => { setTab("review"); setNotice(null); }} className="ml-2 font-semibold underline underline-offset-2">Review now</button>}
            </p>
            <button onClick={() => setNotice(null)} aria-label="Dismiss" className="p-0.5 opacity-60 hover:opacity-100"><X size={14} /></button>
          </div>
        )}

        {/* Tabs */}
        <div className="flex items-center gap-1 mb-6 border-b border-white/[0.06]" role="tablist">
          {(["schedules", "review"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
              className={cn("relative flex items-center gap-2 px-4 py-2.5 text-sm font-medium transition-colors", tab === t ? "text-white" : "text-white/40 hover:text-white/70")}>
              {t === "schedules" ? <><CalendarClock size={14} /> Pilots</> : <><Inbox size={14} /> Review queue</>}
              {t === "review" && queue.length > 0 && (
                <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-violet-600 text-[10px] font-bold">{queue.length}</span>
              )}
              {tab === t && <span className="absolute bottom-0 inset-x-0 h-[2px] bg-violet-500 rounded-full" />}
            </button>
          ))}
          {tab === "schedules" && building === null && pilots.length > 0 && (
            <button onClick={() => setBuilding("new")} disabled={atCap}
              title={atCap ? `Your plan allows ${limits?.maxAutoPilots} Auto-Pilot${limits?.maxAutoPilots === 1 ? "" : "s"}` : undefined}
              className="ml-auto mb-1.5 flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[13px] font-semibold transition-colors">
              <Plus size={14} /> New pilot
            </button>
          )}
        </div>

        {tab === "schedules" && (
          <div className="space-y-4">
            {building === "new" && (
              <ScheduleBuilder videoAccounts={videoAccounts} campaigns={campaigns} maxClipsPerRun={limits?.maxClipsPerRun ?? 3}
                onCancel={() => setBuilding(null)} onSaved={async () => { setBuilding(null); setNotice({ tone: "ok", text: "Pilot launched. Its first check starts within about 15 minutes, or press Run now." }); await load(); }} />
            )}

            {pilots.length === 0 && building === null && <EmptyState onStart={() => setBuilding("new")} />}

            {atCap && building === null && pilots.length > 0 && (
              <p className="text-[12px] text-white/35 flex items-center gap-1.5">
                <Zap size={12} className="text-amber-300" /> You&apos;re using all {limits?.maxAutoPilots} active pilot{limits?.maxAutoPilots === 1 ? "" : "s"}. Pause one to add another, or{" "}
                <Link href="/billing" className="text-violet-300 hover:underline">upgrade</Link>
              </p>
            )}

            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              {pilots.map((p) => building === p.id ? (
                <div key={p.id} className="xl:col-span-2">
                  <ScheduleBuilder editPilot={p} videoAccounts={videoAccounts} campaigns={campaigns} maxClipsPerRun={limits?.maxClipsPerRun ?? 3}
                    onCancel={() => setBuilding(null)} onSaved={async () => { setBuilding(null); setNotice({ tone: "ok", text: "Changes saved. They apply from the next run." }); await load(); }} />
                </div>
              ) : (
                <PilotCard key={p.id} pilot={p} busy={busy} campaigns={campaigns} accounts={accounts}
                  onRun={() => runNow(p)} onToggle={() => toggle(p)} onDelete={() => remove(p.id)}
                  onEdit={() => setBuilding(p.id)} onReview={() => setTab("review")} />
              ))}
            </div>
          </div>
        )}

        {tab === "review" && (
          <>
            {queue.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-white/[0.08] py-16 text-center">
                <Inbox size={26} className="mx-auto text-white/15 mb-3" />
                <p className="text-white/45 text-sm font-medium">All caught up</p>
                <p className="text-white/25 text-[12px] mt-1">New clips from your pilots land here for a quick yes / no.</p>
              </div>
            ) : (
              <>
                {queue.length > 1 && (
                  <div className="flex flex-wrap items-center gap-3 mb-4">
                    <p className="text-[13px] text-white/50 flex-1 min-w-[200px]">{queue.length} clips waiting. Approved clips take your next free post times.</p>
                    <ConfirmButton label={`Approve all ${queue.length}`} confirmLabel={`Yes, schedule all ${queue.length}`} busy={approvingAll} onConfirm={approveAll} />
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {queue.map((item) => (
                    <ReviewCard key={item.id} item={item} busy={approvingAll || busy.has(`q-${item.id}`)} onDecide={(d) => decide(item, d)} />
                  ))}
                </div>
              </>
            )}
            {outcomes && outcomes.n > 0 && <CalibrationPanel summary={outcomes} />}
          </>
        )}
      </div>
    </div>
  );
}

// Faint starfield behind the space-themed headers (decorative).
function Stars() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 opacity-60"
      style={{
        backgroundImage:
          "radial-gradient(1px 1px at 12% 22%, rgba(255,255,255,.5), transparent 60%)," +
          "radial-gradient(1px 1px at 78% 18%, rgba(255,255,255,.35), transparent 60%)," +
          "radial-gradient(1.5px 1.5px at 62% 72%, rgba(255,255,255,.3), transparent 60%)," +
          "radial-gradient(1px 1px at 32% 82%, rgba(255,255,255,.25), transparent 60%)," +
          "radial-gradient(1px 1px at 90% 60%, rgba(255,255,255,.3), transparent 60%)," +
          "radial-gradient(1.5px 1.5px at 45% 35%, rgba(167,139,250,.35), transparent 60%)",
      }} />
  );
}

function EmptyState({ onStart }: { onStart: () => void }) {
  const steps = [
    { icon: Tv, title: "Pick a creator", desc: "Any Twitch or Kick channel. Vybe checks for new streams on your schedule." },
    { icon: Wand2, title: "Choose the look", desc: "Copy a style, split facecam + gameplay, animated subtitles." },
    { icon: Send, title: "Clips land for you", desc: "Review in one tap, or auto-post to YouTube, Instagram, TikTok & X." },
  ];
  return (
    <div className="relative overflow-hidden rounded-3xl border border-white/[0.07] bg-d0e p-6 sm:p-10 text-center">
      <Stars />
      <div className="relative mx-auto w-16 h-16 rounded-2xl bg-violet-600/15 border border-violet-500/25 flex items-center justify-center mb-5 animate-[float_6s_ease-in-out_infinite]">
        <Worker size={30} className="text-violet-300" />
      </div>
      <h2 className="relative text-xl sm:text-2xl font-bold tracking-tight">Launch your first Auto-Pilot</h2>
      <p className="relative text-sm text-white/40 mt-1.5 max-w-md mx-auto">Set it once. Every new stream becomes edited, ready-to-post Shorts.</p>
      <div className="relative grid sm:grid-cols-3 gap-3 mt-7 text-left">
        {steps.map(({ icon: Icon, title, desc }, i) => (
          <div key={title} className="rounded-2xl border border-white/[0.06] bg-white/[0.02] p-4">
            <div className="flex items-center gap-2 mb-1.5">
              <span className="w-5 h-5 rounded-full bg-violet-600/20 text-violet-200 text-[10px] font-bold flex items-center justify-center">{i + 1}</span>
              <Icon size={14} className="text-white/40" />
            </div>
            <p className="text-[13px] font-semibold text-white/85">{title}</p>
            <p className="text-[11px] text-white/35 mt-0.5 leading-relaxed">{desc}</p>
          </div>
        ))}
      </div>
      <button onClick={onStart}
        className="relative mt-7 inline-flex items-center gap-2 bg-violet-600 hover:bg-violet-500 text-white font-semibold px-6 py-3 rounded-xl text-sm transition-colors shadow-[0_0_24px_rgba(51,92,186,0.35)]">
        <Worker size={16} /> Build a pilot
      </button>
    </div>
  );
}

// ── Pilot card ───────────────────────────────────────────────────────────────
function PilotCard({ pilot, busy, campaigns, accounts, onRun, onToggle, onDelete, onEdit, onReview }: {
  pilot: Pilot; busy: ReadonlySet<string>; campaigns: CampaignOption[]; accounts: Account[];
  onRun: () => void; onToggle: () => void; onDelete: () => void; onEdit: () => void; onReview: () => void;
}) {
  const ch = useChannelBadge(pilot.channel, pilot.platform);
  const days = parseJson<number[]>(pilot.days, []);
  const times = parseJson<string[]>(pilot.postTimes, []);
  const tpl = parsePilotTemplate(pilot.template);
  const stats = pilot.stats ?? { review: 0, scheduled: 0, posted: 0, failed: 0 };
  const campaign = tpl.campaignId ? campaigns.find((c) => c.id === tpl.campaignId) : campaigns.find((c) => c.isDefault);
  const running = !!pilot.running || busy.has(`run-${pilot.id}`);
  const [confirming, setConfirming] = useState(false);
  const targets = parseTargets(pilot.targets, pilot.targetAccountId)
    .map((t) => ({ ...t, account: accounts.find((a) => a.id === t.accountId) }))
    .filter((t) => t.account);
  const off = pilot.disconnected ?? [];

  const isLive = !!pilot.liveMode && pilot.liveState === "live";
  const features: { icon: React.ElementType; label: string }[] = [
    ...(pilot.liveMode ? [{ icon: Radio, label: "Live mode" }] : []),
    ...(pilot.source === "top_clips" ? [{ icon: Trophy, label: `Best clips · ${pilot.clipWindow === 7 ? "7 days" : "24h"}` }] : []),
    ...(tpl.styleRef ? [{ icon: Wand2, label: "AI style" }] : []),
    ...(tpl.cropFill === "split" ? [{ icon: LayoutGrid, label: tpl.autoFacecam ? "Split · auto facecam" : "Split screen" }] : []),
    ...(tpl.subtitles?.enabled ? [{ icon: Captions, label: "Subtitles" }] : []),
    ...(!tpl.caption && tpl.aiCaption !== "off" ? [{ icon: Sparkles, label: tpl.aiCaption === "full" ? "AI caption · whole clip" : "AI hook caption" }] : []),
    { icon: pilot.autoPost ? Sparkles : Eye, label: pilot.autoPost ? `Auto-post ≥${pilot.minConfidence}%` : "Review first" },
  ];

  return (
    <article className={cn("min-w-0 rounded-2xl border bg-d0f p-4 sm:p-5 flex flex-col gap-4 transition-colors",
      pilot.enabled ? "border-white/[0.08]" : "border-white/[0.05] opacity-80")}>
      <div className="flex items-start gap-3">
        <div className="relative flex-shrink-0">
          {ch?.avatar
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={ch.avatar} alt="" className="w-11 h-11 rounded-full border border-white/10" />
            : <span className="w-11 h-11 rounded-full bg-violet-600/15 border border-violet-500/20 flex items-center justify-center"><Tv size={16} className="text-violet-300" /></span>}
          <span className={cn("absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border-2 border-d0f",
            pilot.enabled ? "bg-emerald-400" : "bg-white/25")} aria-hidden="true" />
          <span className="absolute -top-1 -left-1 flex items-center justify-center w-5 h-5 rounded-full bg-d0f border border-white/10"
            title={pilot.platform === "kick" ? "Kick" : "Twitch"}>
            <BrandIcon platform={pilot.platform === "kick" ? "kick" : "twitch"} size={10} />
          </span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold truncate">{ch?.displayName ?? pilot.channel}</h3>
            {running ? (
              <span className="flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border flex-shrink-0 bg-violet-500/15 text-violet-200 border-violet-500/30">
                <Loader2 size={10} className="animate-spin" /> Clipping now
              </span>
            ) : pilot.enabled && isLive ? (
              <span className="flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border flex-shrink-0 bg-red-500/15 text-red-300 border-red-500/30">
                <span className="relative flex w-1.5 h-1.5">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75 animate-ping motion-reduce:animate-none" />
                  <span className="relative inline-flex w-1.5 h-1.5 rounded-full bg-red-400" />
                </span>
                LIVE · clipping
              </span>
            ) : (
              <span className={cn("text-[10px] font-semibold px-2 py-0.5 rounded-full border flex-shrink-0",
                pilot.enabled ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/25" : "bg-white/[0.05] text-white/40 border-white/[0.1]")}>
                {!pilot.enabled ? "Paused" : pilot.liveMode ? "Waiting for stream" : "Active"}
              </span>
            )}
          </div>
          <p className="text-[12px] text-white/40 mt-0.5">
            {pilot.liveMode
              ? <>Clips while live{isLive && pilot.liveClips != null ? ` · ${pilot.liveClips}/${pilot.clipsPerRun} this stream` : ` · up to ${pilot.clipsPerRun}/stream`}</>
              : <>{scheduleText(pilot.cadence, days, times)} · {pilot.clipsPerRun} clip{pilot.clipsPerRun > 1 ? "s" : ""}/stream</>}
          </p>
        </div>
        <div className="flex items-center gap-0.5 flex-shrink-0">
          <IconBtn label="Edit" onClick={onEdit}><Pencil size={15} /></IconBtn>
          <IconBtn label={pilot.enabled ? "Pause" : "Resume"} onClick={onToggle} disabled={busy.has(`toggle-${pilot.id}`)}>
            {pilot.enabled ? <Pause size={15} /> : <Play size={15} />}
          </IconBtn>
          <IconBtn label="Delete" onClick={() => setConfirming(true)} disabled={busy.has(`del-${pilot.id}`)} danger><Trash2 size={15} /></IconBtn>
        </div>
      </div>

      {confirming && (
        <div role="alertdialog" aria-label="Delete this pilot?" className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] p-3 flex flex-wrap items-center gap-2">
          <p className="text-[12px] text-rose-100/90 flex-1 min-w-[180px]">Delete this pilot? Its clips in review and its scheduled posts stay.</p>
          <button autoFocus onClick={() => setConfirming(false)} className="px-3 py-1.5 rounded-lg text-[12px] font-semibold text-white/70 hover:bg-white/[0.06]">Keep it</button>
          <button onClick={() => { setConfirming(false); onDelete(); }} className="px-3 py-1.5 rounded-lg text-[12px] font-semibold bg-rose-600 hover:bg-rose-500">Delete pilot</button>
        </div>
      )}

      <div className="flex flex-wrap gap-1.5">
        {features.map(({ icon: Icon, label }) => (
          <span key={label} className="inline-flex items-center gap-1 rounded-full bg-white/[0.04] border border-white/[0.07] px-2 py-0.5 text-[10px] text-white/55">
            <Icon size={10} /> {label}
          </span>
        ))}
        {campaign && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.07] border border-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-300/90">
            $ {campaign.name}
          </span>
        )}
      </div>

      {/* Where clips go */}
      {targets.length > 0 && (
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[10px] uppercase tracking-wider font-semibold text-white/30 flex-shrink-0">Posts to</span>
          <div className="flex flex-wrap gap-1.5 min-w-0">
            {targets.map((t) => (
              <span key={t.accountId} title={`${PLATFORM_LABEL[t.account!.platform] ?? t.account!.platform} · @${t.account!.username.replace(/^@/, "")} · ${offsetLabel(t.offsetMin)}`}
                className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.04] border border-white/[0.07] pl-1.5 pr-2 py-0.5 text-[10px] text-white/60 max-w-[160px]">
                <BrandIcon platform={t.account!.platform} size={11} />
                <span className="truncate">@{t.account!.username.replace(/^@/, "")}</span>
                {t.offsetMin > 0 && <span className="text-white/30 tabular-nums">{offsetLabel(t.offsetMin)}</span>}
              </span>
            ))}
          </div>
        </div>
      )}

      {off.length > 0 && (
        <p className="rounded-lg border border-amber-500/20 bg-amber-500/[0.05] px-3 py-2 text-[11px] text-amber-200/85 flex items-start gap-1.5">
          <Unplug size={12} className="mt-px shrink-0" />
          <span>{off.map((u) => `@${u.replace(/^@/, "")}`).join(", ")} {off.length === 1 ? "is" : "are"} disconnected, so clips skip {off.length === 1 ? "it" : "them"}.{" "}
            <Link href="/accounts" className="font-semibold underline underline-offset-2">Reconnect</Link></span>
        </p>
      )}

      {/* Stats */}
      <div className={cn("grid gap-2", stats.failed > 0 ? "grid-cols-4" : "grid-cols-3")}>
        {([
          ["In review", stats.review, "text-amber-300", onReview],
          ["Scheduled", stats.scheduled, "text-violet-300", "/calendar"],
          ["Posted", stats.posted, "text-emerald-300", "/dashboard"],
          ...(stats.failed > 0 ? [["Failed", stats.failed, "text-rose-300", "/dashboard"] as const] : []),
        ] as const).map(([label, n, cls, to]) => {
          const box = "rounded-xl bg-white/[0.03] border px-3 py-2 text-left min-w-0";
          const inner = (
            <>
              <p className={cn("text-lg font-bold tabular-nums leading-tight", n > 0 ? cls : "text-white/25")}>{n}</p>
              <p className="text-[10px] uppercase tracking-wider text-white/30 font-semibold truncate">{label}</p>
            </>
          );
          const link = cn(box, "border-white/[0.09] hover:bg-white/[0.06] transition-colors");
          return n === 0 ? <div key={label} className={cn(box, "border-white/[0.05]")}>{inner}</div>
            : typeof to === "string" ? <Link key={label} href={to} className={link}>{inner}</Link>
              : <button key={label} onClick={to} className={link}>{inner}</button>;
        })}
      </div>

      {/* What the last run did */}
      {pilot.lastError ? (
        <p className="rounded-lg border border-amber-500/20 bg-amber-500/[0.05] px-3 py-2 text-[12px] text-amber-200/85 flex items-start gap-1.5 break-words min-w-0">
          <AlertCircle size={13} className="mt-0.5 shrink-0" /> <span className="min-w-0">{pilot.lastError}</span>
        </p>
      ) : (
        <p className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[12px] text-white/60 flex items-start gap-1.5 break-words min-w-0">
          <Info size={13} className="mt-0.5 shrink-0 text-white/30" />
          <span className="min-w-0">{pilot.lastResult ?? (pilot.lastRunAt ? "The last run finished without problems." : "Hasn't run yet. The first check starts within about 15 minutes.")}</span>
        </p>
      )}

      <div className="flex items-center justify-between gap-3 pt-1 border-t border-white/[0.05]">
        <p className="text-[11px] text-white/35 flex items-center gap-1.5 min-w-0">
          <Clock size={11} className="flex-shrink-0" />
          <span className="truncate">
            {!pilot.enabled ? "Paused" : running ? "This can take a few minutes" : nextCheckText(pilot, isLive)}
            {pilot.lastRunAt && ` · last ran ${formatDistanceToNow(new Date(pilot.lastRunAt), { addSuffix: true })}`}
          </span>
        </p>
        <button onClick={onRun} disabled={running}
          className="flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] text-[12px] font-semibold text-white/80 disabled:opacity-50">
          {running ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
          {running ? "Clipping…" : "Run now"}
        </button>
      </div>
    </article>
  );
}

// The cron looks every ~15 minutes, so "due" isn't "overdue".
function nextCheckText(pilot: Pilot, isLive: boolean): string {
  const label = pilot.liveMode ? (isLive ? "Next live scan" : "Checks if live") : "Next check";
  if (!pilot.nextRunAt || Date.parse(pilot.nextRunAt) <= Date.now()) return `${label} soon`;
  return `${label} ${formatDistanceToNow(new Date(pilot.nextRunAt), { addSuffix: true })}`;
}

// Two clicks for things that act on several clips at once.
function ConfirmButton({ label, confirmLabel, busy, onConfirm }: { label: string; confirmLabel: string; busy: boolean; onConfirm: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <div className="flex items-center gap-2">
      {sure && !busy && <button onClick={() => setSure(false)} className="px-3 py-2 rounded-lg text-[13px] text-white/50 hover:text-white">Cancel</button>}
      <button disabled={busy} onClick={() => { if (sure) { setSure(false); onConfirm(); } else setSure(true); }}
        className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-[13px] font-semibold">
        {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={14} />} {busy ? "Approving…" : sure ? confirmLabel : label}
      </button>
    </div>
  );
}

function IconBtn({ label, onClick, disabled, danger, children }: {
  label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode;
}) {
  return (
    <button onClick={onClick} disabled={disabled} title={label} aria-label={label}
      className={cn("p-2 rounded-lg text-white/45 hover:bg-white/[0.06] transition-colors disabled:opacity-40",
        danger ? "hover:text-red-400" : "hover:text-white")}>
      {children}
    </button>
  );
}

// ── Signal calibration ───────────────────────────────────────────────────────
// How the detection signals correlate with real views on published clips —
// the ground truth for tuning auto-post thresholds.
function CalibrationPanel({ summary }: { summary: OutcomeSummary }) {
  const fmt = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v));
  const scored = summary.byAiScore.filter((b) => b.n > 0);
  return (
    <div className="mt-8 rounded-2xl border border-white/[0.08] bg-d0f p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Sparkles size={13} className="text-violet-400/70" />
        <h3 className="text-[13px] font-semibold text-white/70">Signal calibration</h3>
        <span className="text-[11px] text-white/25">{summary.n} published clip{summary.n === 1 ? "" : "s"} tracked</span>
      </div>
      {scored.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {scored.map((b) => (
            <div key={b.label} className="rounded-xl bg-white/[0.03] border border-white/[0.06] px-3 py-2">
              <p className="text-[10px] text-white/35 font-medium">{b.label}</p>
              <p className="text-[15px] font-bold text-white/80 tabular-nums">{fmt(b.avgViews)} <span className="text-[10px] font-medium text-white/30">avg views</span></p>
              <p className="text-[10px] text-white/25 tabular-nums">median {fmt(b.medViews)} · {b.n} clip{b.n === 1 ? "" : "s"}</p>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {summary.correlations.map((c) => (
          <span key={c.signal} className="text-[11px] text-white/35">
            {c.signal}:{" "}
            {c.r == null
              ? <span className="text-white/20">need {Math.max(0, 5 - c.n)} more clips</span>
              : <span className={c.r >= 0.3 ? "text-emerald-300" : c.r <= -0.1 ? "text-red-300" : "text-white/55"}>r = {c.r}</span>}
          </span>
        ))}
      </div>
      <p className="text-[10px] text-white/20 leading-relaxed">
        Views refresh automatically for 30 days after posting. Once enough clips accumulate, use the strongest signal to tune your confidence threshold.
      </p>
    </div>
  );
}

// ── Review card ──────────────────────────────────────────────────────────────
function ReviewCard({ item, busy, onDecide }: {
  item: QueueItem; busy: boolean; onDecide: (d: Decision) => Promise<boolean>;
}) {
  // null = the default: the pilot's next free post time (or right away).
  const [when, setWhen] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(item.videoTitle);
  const [caption, setCaption] = useState(item.content);
  const [discarding, setDiscarding] = useState(false);
  const [videoGone, setVideoGone] = useState(false);
  const customMs = when ? new Date(when).getTime() : NaN;
  const badTime = when !== null && (Number.isNaN(customMs) || isBefore(customMs, -60_000));
  const off = item.targets.filter((t) => !t.connected);
  const allOff = off.length === item.targets.length;
  const limit = Math.min(...item.targets.map((t) => CAPTION_LIMIT[t.platform] ?? 5000));
  const approve = () => onDecide({
    action: "approve",
    ...(when ? { scheduledAt: new Date(when).toISOString() } : {}),
    ...(title.trim() && title !== item.videoTitle ? { title: title.trim() } : {}),
    ...(caption.trim() && caption !== item.content ? { content: caption.trim() } : {}),
  });
  const conf = item.confidence ?? 0;
  const confColor = conf >= 75 ? "text-emerald-300 border-emerald-500/30 bg-emerald-500/10"
    : conf >= 45 ? "text-amber-300 border-amber-500/30 bg-amber-500/10"
      : "text-white/50 border-white/15 bg-white/[0.05]";

  return (
    <article className="rounded-2xl border border-white/[0.08] bg-d0f overflow-hidden flex flex-col">
      <div className="relative bg-black">
        {item.url && !videoGone ? (
          <video src={item.url} controls playsInline preload="metadata" onError={() => setVideoGone(true)} className="w-full aspect-[9/16] max-h-[380px] object-contain" />
        ) : (
          <div className="w-full aspect-[9/16] max-h-[380px] flex items-center justify-center text-white/20 text-sm">{videoGone ? "This video is no longer available" : "No preview"}</div>
        )}
        {item.confidence != null && (
          <span className={cn("absolute top-2 right-2 text-[10px] font-bold px-2 py-0.5 rounded-full border backdrop-blur", confColor)}>{conf}% match</span>
        )}
      </div>
      <div className="p-3.5 space-y-3 flex-1 flex flex-col">
        {editing ? (
          <div className="space-y-2">
            <label className="block">
              <span className="text-[11px] text-white/45">Title</span>
              <input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} autoFocus
                className="mt-1 w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 text-[13px] text-white/85 outline-none focus:border-violet-500/50" />
            </label>
            <label className="block">
              <span className="flex justify-between text-[11px] text-white/45">Caption
                <span className={cn("tabular-nums", caption.length > limit && "text-amber-300")}>{caption.length}/{limit}</span></span>
              <textarea value={caption} rows={5} onChange={(e) => setCaption(e.target.value)}
                className="mt-1 w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 text-[12px] leading-relaxed text-white/80 outline-none focus:border-violet-500/50 resize-y" />
            </label>
            {item.targets.length > 1 && <p className="text-[11px] text-white/35">A changed caption is used on every account, shortened where a platform allows less.</p>}
          </div>
        ) : (
          <button onClick={() => setEditing(true)} title="Edit title and caption" className="group text-left">
            <span className="flex items-start gap-1.5">
              <span className="text-[13px] text-white/85 line-clamp-2 leading-snug font-medium flex-1">{title}</span>
              <Pencil size={12} className="mt-0.5 shrink-0 text-white/30 group-hover:text-white/70" />
            </span>
            <span className="mt-1 block text-[11px] text-white/40 line-clamp-2 whitespace-pre-line">{caption}</span>
          </button>
        )}
        {(item.channel || item.clipLength) && (
          <p className="text-[11px] text-white/35 truncate" title={item.streamTitle ?? undefined}>
            {[item.clipLength && `${Math.round(item.clipLength)}s`, item.channel && `from ${item.channel}`, item.streamTitle].filter(Boolean).join(" · ")}
          </p>
        )}
        {(item.viralityScore != null || item.clipRequested) && (
          <div className="flex items-center gap-1.5 flex-wrap">
            {item.viralityScore != null && (
              <span title={item.viralityVerdict ?? undefined}
                className={cn("inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border",
                  item.viralityScore >= 70 ? "text-emerald-300 border-emerald-500/30 bg-emerald-500/10"
                    : item.viralityScore >= 55 ? "text-amber-300 border-amber-500/30 bg-amber-500/10"
                      : "text-white/45 border-white/15 bg-white/[0.05]")}>
                <Sparkles size={9} /> AI {item.viralityScore}
              </span>
            )}
            {item.clipRequested && (
              <span className="text-[10px] font-medium px-2 py-0.5 rounded-full border text-violet-300 border-violet-500/30 bg-violet-500/10">Chat said “clip it”</span>
            )}
          </div>
        )}
        {item.viralityVerdict && <p className="text-[11px] text-white/35 line-clamp-2">{item.viralityVerdict}</p>}
        <div className="flex flex-wrap items-center gap-1.5">
          {item.targets.map((t) => (
            <span key={t.postId} title={`@${t.username.replace(/^@/, "")}${t.offsetMin ? ` · ${offsetLabel(t.offsetMin)}` : ""}`}
              className="inline-flex items-center gap-1 rounded-full bg-white/[0.04] border border-white/[0.07] pl-1.5 pr-2 py-0.5 text-[10px] text-white/55">
              <BrandIcon platform={t.platform} size={10} />
              {t.offsetMin > 0 ? <span className="tabular-nums">{offsetLabel(t.offsetMin)}</span> : <span className="truncate max-w-[90px]">@{t.username.replace(/^@/, "")}</span>}
            </span>
          ))}
          <span className="text-[10px] text-white/25 ml-auto">{formatDistanceToNow(new Date(item.createdAt), { addSuffix: true })}</span>
        </div>
        {off.length > 0 && (
          <p className="text-[11px] text-amber-200/85 flex items-start gap-1.5"><Unplug size={12} className="mt-px shrink-0" />
            <span>{off.map((t) => `@${t.username.replace(/^@/, "")}`).join(", ")} {off.length === 1 ? "is" : "are"} disconnected. <Link href="/accounts" className="font-semibold underline underline-offset-2">Reconnect</Link></span></p>
        )}
        <div className="mt-auto space-y-2">
          {when === null ? (
            <button onClick={() => setWhen(localDatetimeValue(item.nextSlot ? new Date(item.nextSlot) : new Date(new Date().getTime() + 3_600_000)))}
              className="w-full flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] px-3 py-2 text-left text-[12px] text-white/70 transition-colors">
              <Clock size={13} className="text-white/35 shrink-0" />
              <span className="flex-1">{item.nextSlot ? `Posts ${whenText(item.nextSlot)}` : "Posts right away"}</span>
              <span className="text-violet-300 font-medium">Change</span>
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <label className="flex-1 min-w-0">
                <span className="sr-only">Post at</span>
                <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)}
                  className="w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 text-xs text-white/80 outline-none focus:border-violet-500/50 [color-scheme:dark]" />
              </label>
              <button onClick={() => setWhen(null)} aria-label="Use the default time" title="Use the default time" className="p-2 text-white/40 hover:text-white"><X size={14} /></button>
            </div>
          )}
          {badTime && <p className="text-[11px] text-amber-300">Pick a time in the future.</p>}
          {discarding ? (
            <div role="alertdialog" aria-label="Discard this clip?" className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-2.5 space-y-2">
              <p className="text-[12px] text-rose-100/90">Discard this clip? The video is deleted for good.</p>
              <div className="flex gap-2">
                <button autoFocus onClick={() => setDiscarding(false)} className="flex-1 py-1.5 rounded-lg text-[12px] font-semibold text-white/70 hover:bg-white/[0.06]">Keep it</button>
                <button disabled={busy} onClick={() => onDecide({ action: "reject" })} className="flex-1 py-1.5 rounded-lg text-[12px] font-semibold bg-rose-600 hover:bg-rose-500 disabled:opacity-50">
                  {busy ? "Discarding…" : "Discard"}</button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button onClick={approve} disabled={busy || badTime || allOff || videoGone}
                className="flex-1 flex items-center justify-center gap-1.5 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white font-semibold py-2 rounded-lg text-[13px] transition-colors">
                {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={14} />}
                {item.targets.length > 1 ? `Approve · ${item.targets.length} platforms` : "Approve"}
              </button>
              {item.url && !videoGone && (
                <Link href={`/clips?gen=${encodeURIComponent(item.url)}&t=${encodeURIComponent(title)}`} title="Open the video in the clip editor"
                  className="px-3 py-2 rounded-lg border border-white/[0.08] text-white/60 hover:text-white text-[13px] transition-colors">Edit video</Link>
              )}
              <button onClick={() => setDiscarding(true)} disabled={busy} title="Discard" aria-label="Discard clip"
                className="p-2 rounded-lg border border-white/[0.08] text-white/50 hover:text-red-400 transition-colors disabled:opacity-40">
                <Trash2 size={15} />
              </button>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
