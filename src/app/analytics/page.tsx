"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { formatDistanceToNow } from "date-fns";
import { AlertCircle, ArrowDownRight, ArrowUpRight, BarChart2, ChevronDown, DollarSign, RefreshCw, Trophy } from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import { inPeriod, median, PERIODS, type Period } from "@/lib/analytics-view";
import { parseDbTime } from "@/lib/auto-reply";
import { effectiveCampaign, formatMoney, videoRevenue, viewsToQualify } from "@/lib/campaigns";
import { parseCampaignGoals, platformBaselines, scoreVideos, type Goals, type PerfInput, type Verdict } from "@/lib/performance";
import { PLATFORM_LABEL } from "@/lib/post-targets";
import { postLabel } from "@/lib/post-title";
import { cn, safeFetch } from "@/lib/utils";
import { CampaignManager, type Campaign } from "./Campaigns";
import { PostingTimes, ViewsChart } from "./Charts";
import { GoalCheckPanel } from "./GoalCheck";
import { PostTable } from "./PostTable";
import { fmt, type AnalyticsRow, type Video } from "./types";

type Refresh = {
  refreshed: number; skipped: number; missing: number[]; untracked: number;
  problems: { accountId: number; platform: string; username: string; error: string; needsReconnect: boolean }[];
};

const PLATFORMS = ["youtube", "instagram", "tiktok", "twitter"];

function postUrl(platform: string, id: string | null, username: string): string | null {
  const name = username.replace(/^@/, "");
  if (!id) return null;
  switch (platform) {
    case "youtube":   return `https://youtube.com/watch?v=${id}`;
    case "twitter":   return `https://x.com/${name || "i"}/status/${id}`;
    // Graph API media IDs aren't /p/ shortcodes, so link the profile instead.
    case "instagram": return name ? `https://instagram.com/${name}/` : null;
    case "tiktok":    return `https://tiktok.com/@${name}/video/${id}`;
    default:          return null;
  }
}

function toVideo({ analytics: a, post, account }: AnalyticsRow, campaigns: Campaign[]): Video {
  const views = a.impressions || a.reach || 0;
  const likes = a.likes ?? 0, comments = a.comments ?? 0;
  const engagement = likes + comments + (a.shares ?? 0);
  const campaign = effectiveCampaign(post.campaignId, campaigns);
  const need = viewsToQualify(campaign);
  return {
    id: post.id, platform: post.platform, title: postLabel(post).split("\n")[0].slice(0, 120) || "Untitled post", username: account.username,
    url: postUrl(post.platform, post.platformPostId, account.username), at: parseDbTime(post.publishedAt),
    views, reach: a.reach ?? 0, likes, comments, shares: post.platform === "youtube" ? null : a.shares ?? 0,
    engagement, rate: views > 0 ? (engagement / views) * 100 : 0,
    campaignId: post.campaignId, campaign, revenue: videoRevenue(views, campaign), toQualify: need != null ? need - views : null,
  };
}

const sum = (videos: Video[], key: "views" | "likes" | "comments" | "engagement") => videos.reduce((s, v) => s + v[key], 0);

/** Change against the period before, or nothing when there's no fair comparison. */
function Delta({ now, before, days }: { now: number; before: number; days: string }) {
  if (!(before > 0)) return null;
  const pct = Math.round(((now - before) / before) * 100);
  const Icon = pct >= 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={cn("inline-flex items-center gap-0.5 text-[11px] font-medium", pct > 0 ? "text-emerald-300" : pct < 0 ? "text-rose-300" : "text-white/40")}
      title={`Compared with the ${days} days before`}>
      {pct !== 0 && <Icon size={12} />}{pct > 0 ? "+" : ""}{pct > 999 ? "999+" : pct}% <span className="text-white/35 font-normal">vs {days} days before</span>
    </span>
  );
}

export default function AnalyticsPage() {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [now, setNow] = useState(0);
  const [rows, setRows] = useState<AnalyticsRow[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [goals, setGoals] = useState<Goals>({});
  const [refreshing, setRefreshing] = useState(false);
  const [report, setReport] = useState<Refresh | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [platform, setPlatform] = useState("all");
  const [chosen, setChosen] = useState<Period | null>(null);
  const [showCampaigns, setShowCampaigns] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);

  const loadRows = useCallback(async () => {
    const d = await safeFetch<AnalyticsRow[] | null>("/api/analytics", undefined, null);
    if (d) { setRows(d); setNow(Date.now()); }
    return !!d;
  }, []);
  const loadCampaigns = useCallback(async () => {
    const d = await safeFetch<Campaign[] | null>("/api/campaigns", undefined, null);
    if (d) setCampaigns(d);
    return !!d;
  }, []);

  const refresh = useCallback(async (manual: boolean) => {
    setRefreshing(true); setRefreshFailed(false);
    const res = await safeFetch<Refresh | null>(`/api/analytics${manual ? "" : "?maxAgeMinutes=5"}`, { method: "POST" }, null);
    if (res) { setReport(res); if (res.refreshed || res.missing.length) await loadRows(); }
    else setRefreshFailed(true);
    setRefreshing(false);
  }, [loadRows]);

  // Saved numbers first, then fresh ones from the platforms.
  const start = useCallback(async () => {
    const [a, b, g] = await Promise.all([loadRows(), loadCampaigns(), safeFetch<Goals | null>("/api/analytics/goals", undefined, null)]);
    // Goals and campaigns too: editing them on top of a failed load would overwrite the real ones.
    if (!a || !b || !g) { setState("error"); return; }
    setGoals(g); setState("ready");
    await refresh(false);
  }, [loadRows, loadCampaigns, refresh]);

  useEffect(() => { const t = setTimeout(() => void start(), 0); return () => clearTimeout(t); }, [start]);

  // Scored over everything so a filter doesn't move the bar.
  const everything = rows.map((r) => toVideo(r, campaigns));
  const inputs: PerfInput[] = everything.map((v) => ({
    id: v.id, platform: v.platform, views: v.views, likes: v.likes, comments: v.comments, shares: v.shares ?? 0, revenue: v.revenue,
    campaignGoals: parseCampaignGoals(v.campaign?.goals), publishedAt: v.at ? new Date(v.at).toISOString() : null,
  }));
  const scores = scoreVideos(inputs, goals, now);
  for (const v of everything) v.result = scores.get(v.id);

  const period: Period = chosen ?? (inPeriod(everything, "30", now).length ? "30" : "all");
  const periodText = period === "all" ? "" : ` in the last ${period} days`;
  const onPlatform = platform === "all" ? everything : everything.filter((v) => v.platform === platform);
  const videos = inPeriod(onPlatform, period, now);
  const before = inPeriod(onPlatform, period, now, 1);
  // Over a week, most views are still to come, so the newest week always looks worse.
  const comparable = period === "30" || period === "90";
  const shown = verdict ? videos.filter((v) => v.result?.verdict === verdict) : videos;
  const used = PLATFORMS.filter((p) => everything.some((v) => v.platform === p));

  const views = sum(videos, "views"), engagement = sum(videos, "engagement");
  const typical = median(videos.map((v) => v.views));
  const best = [...videos].sort((a, b) => b.views - a.views)[0];
  const lastFetched = Math.max(0, ...rows.map((r) => parseDbTime(r.analytics.fetchedAt)));

  // Totals are kept per currency: campaigns can pay in different currencies.
  const revenue = new Map<string, number>();
  for (const v of videos) if (v.campaign) revenue.set(v.campaign.currency, (revenue.get(v.campaign.currency) ?? 0) + v.revenue);
  const revenueByCampaign = new Map<number, number>(), videosByCampaign = new Map<number, number>();
  for (const v of everything) {
    if (!v.campaign) continue;
    revenueByCampaign.set(v.campaign.id, (revenueByCampaign.get(v.campaign.id) ?? 0) + v.revenue);
    videosByCampaign.set(v.campaign.id, (videosByCampaign.get(v.campaign.id) ?? 0) + 1);
  }

  const tiles = [
    { label: "Views", value: fmt(views), extra: comparable && <Delta now={views} before={sum(before, "views")} days={period} /> },
    { label: "Typical video", value: fmt(typical), extra: <span className="text-[11px] text-white/35">half your videos get more</span> },
    { label: "Likes", value: fmt(sum(videos, "likes")) },
    { label: "Comments", value: fmt(sum(videos, "comments")) },
    { label: "Engagement rate", value: `${(views ? (engagement / views) * 100 : 0).toFixed(1)}%`, extra: <span className="text-[11px] text-white/35">likes, comments and shares per view</span> },
  ];
  const chip = (on: boolean) => cn("flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors", on ? "bg-white/[0.1] text-white/90" : "text-white/45 hover:text-white/75 hover:bg-white/[0.04]");

  return (
    <div className="min-h-full bg-d0a text-white">
      <div className="max-w-5xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <PageHeader eyebrow="Analytics" title="Performance"
          description={rows.length === 0 ? "How your posts do on every platform."
            : <>{rows.length} post{rows.length === 1 ? "" : "s"} tracked{lastFetched ? <> · updated {formatDistanceToNow(lastFetched, { addSuffix: true })}</> : null}</>}
          actions={rows.length > 0 && (
            <button type="button" onClick={() => void refresh(true)} disabled={refreshing}
              className="flex items-center gap-2 px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.09] border border-white/[0.08] text-white/70 rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
              <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} /> {refreshing ? "Updating…" : "Update"}
            </button>
          )} />

        {state === "loading" ? (
          <div aria-label="Loading" className="space-y-4 animate-pulse">
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">{[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-24 rounded-2xl bg-white/[0.04]" />)}</div>
            <div className="h-64 rounded-2xl bg-white/[0.04]" /><div className="h-64 rounded-2xl bg-white/[0.04]" />
          </div>
        ) : state === "error" ? (
          <div role="alert" className="bg-d12 border border-white/[0.06] rounded-2xl px-6 py-14 text-center">
            <AlertCircle size={24} className="mx-auto text-amber-300 mb-3" />
            <p className="text-sm text-white/65">Your numbers couldn&apos;t be loaded. Nothing is lost.</p>
            <button type="button" onClick={() => { setState("loading"); void start(); }} className="mt-4 px-4 py-2 rounded-lg border border-white/10 bg-white/[0.06] hover:bg-white/[0.1] text-[13px] font-semibold">Try again</button>
          </div>
        ) : (
          <div className="space-y-4">
            {(refreshFailed || (report && (report.problems.length > 0 || report.skipped > 0))) && (
              <div role="status" className="rounded-2xl border border-amber-500/25 bg-amber-500/[0.07] px-4 py-3 text-[13px] text-white/75 space-y-1.5">
                {refreshFailed && <p>The latest numbers couldn&apos;t be fetched. You&apos;re seeing the last saved ones.</p>}
                {report?.problems.map((p) => (
                  <p key={p.accountId} className="flex flex-wrap items-center gap-x-2">
                    <BrandIcon platform={p.platform} size={13} />
                    <span className="font-semibold">@{p.username.replace(/^@/, "")}</span><span>{p.error}</span>
                    {p.needsReconnect && <Link href="/accounts" className="font-semibold text-amber-300 hover:underline">Reconnect</Link>}
                  </p>
                ))}
                {!!report?.skipped && <p>{report.skipped === 1 ? "1 older post wasn't" : `${report.skipped} older posts weren't`}{" reached this time. "} Press Update again to continue.</p>}
              </div>
            )}

            {rows.length === 0 ? (
              <div className="bg-d12 border border-white/[0.06] rounded-2xl px-6 py-14 text-center">
                <BarChart2 size={28} className="mx-auto text-white/20 mb-3" />
                <p className="text-sm font-medium text-white/70">No numbers yet</p>
                <p className="text-[13px] text-white/45 mt-1">Post a video with Vybe and its views, likes and comments show up here.</p>
                <Link href="/compose" className="inline-block mt-4 px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-[13px] font-semibold text-[#fff]">Create a post</Link>
              </div>
            ) : (
              <>
                {/* Filters: everything below follows them */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <div role="group" aria-label="Time range" className="flex rounded-lg border border-white/[0.08] p-0.5">
                    {PERIODS.map((p) => <button key={p.key} type="button" aria-pressed={period === p.key} onClick={() => setChosen(p.key)} className={cn(chip(period === p.key), "rounded-md px-2.5 py-1")}>{p.label}</button>)}
                  </div>
                  {used.length > 1 && (
                    <div role="group" aria-label="Platform" className="flex flex-wrap gap-1">
                      {["all", ...used].map((p) => (
                        <button key={p} type="button" aria-pressed={platform === p} onClick={() => setPlatform(p)} className={chip(platform === p)}>
                          {p !== "all" && <BrandIcon platform={p} size={13} />}{p === "all" ? "All" : PLATFORM_LABEL[p]}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {videos.length > 0 && (
                  <>
                    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                      {tiles.map((t, i) => (
                        <div key={t.label} data-tile={t.label} className={cn("min-w-0 bg-d12 border border-white/[0.06] rounded-2xl p-4", i === 0 && "col-span-2 lg:col-span-1")}>
                          <p className="text-[12px] text-white/45">{t.label}</p>
                          <p className="text-2xl font-bold text-white/95 leading-tight mt-1">{t.value}</p>
                          {t.extra && <p className="mt-1 leading-snug">{t.extra}</p>}
                        </div>
                      ))}
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] gap-4">
                      <ViewsChart key={`${platform}${period}`} videos={videos} period={period} now={now} />
                      <PostingTimes videos={videos} now={now} />
                    </div>

                    {best && best.views > 0 && (
                      <div className="bg-d12 border border-white/[0.06] rounded-2xl p-4 flex items-center gap-4">
                        <Trophy size={20} className="text-amber-300 flex-shrink-0" />
                        <div className="min-w-0 flex-1">
                          <p className="text-[12px] text-white/45">Most viewed{periodText}</p>
                          {best.url ? <a href={best.url} target="_blank" rel="noopener noreferrer" className="block text-sm font-medium text-white/85 hover:text-white truncate">{best.title}</a>
                            : <p className="text-sm font-medium text-white/85 truncate">{best.title}</p>}
                        </div>
                        <p className="text-right flex-shrink-0"><span className="block text-xl font-bold text-white/95">{fmt(best.views)}</span><span className="text-[11px] text-white/40">views</span></p>
                      </div>
                    )}
                  </>
                )}

                <div className="bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden">
                  <div className="flex flex-wrap items-center gap-4 p-4">
                    <div className="flex items-center justify-center w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex-shrink-0"><DollarSign size={18} className="text-emerald-300" /></div>
                    <div className="min-w-[180px] flex-1">
                      <p className="text-[12px] text-white/45">Estimated revenue{periodText}</p>
                      <p className="text-2xl font-bold text-white/95 leading-tight">
                        {revenue.size ? [...revenue].map(([cur, v]) => formatMoney(v, cur)).join(" + ") : campaigns.length ? formatMoney(0, campaigns.find((c) => c.isDefault)?.currency) : "–"}
                      </p>
                      <p className="text-[12px] text-white/40 mt-0.5">
                        {campaigns.length === 0 ? "Paid per view? Add a campaign to see what your videos earn."
                          : `From ${fmt(videos.reduce((s, v) => s + (v.campaign ? v.views : 0), 0))} views in ${campaigns.length} campaign${campaigns.length === 1 ? "" : "s"}`}
                      </p>
                    </div>
                    <button type="button" onClick={() => setShowCampaigns((v) => !v)} aria-expanded={showCampaigns}
                      className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] text-white/75">
                      {campaigns.length === 0 ? "Add campaign" : "Manage campaigns"} <ChevronDown size={13} className={`transition-transform ${showCampaigns ? "rotate-180" : ""}`} />
                    </button>
                  </div>
                  {showCampaigns && (
                    <div className="border-t border-white/[0.06] p-4 bg-black/20">
                      <CampaignManager campaigns={campaigns} onChange={async () => { await loadCampaigns(); }} revenueByCampaign={revenueByCampaign} videosByCampaign={videosByCampaign} />
                    </div>
                  )}
                </div>

                <GoalCheckPanel results={videos.flatMap((v) => v.result ?? [])} platforms={used} baselines={platformBaselines(inputs, now)}
                  goals={goals} onGoalsSaved={setGoals} filter={verdict} onFilter={setVerdict} />

                <PostTable videos={shown} campaigns={campaigns} missing={new Set(report?.missing)}
                  emptyText={verdict && videos.length ? "No posts have this result." : `Nothing posted${platform === "all" ? "" : ` on ${PLATFORM_LABEL[platform]}`}${periodText}.`}
                  onAssigned={(id, campaignId) => setRows((prev) => prev.map((r) => (r.post.id === id ? { ...r, post: { ...r.post, campaignId } } : r)))} />
              </>
            )}

            {!!report?.untracked && (
              <p className="text-[12px] text-white/40">
                {report.untracked === 1 ? "1 post isn't" : `${report.untracked} posts aren't`}{" counted here. "}TikTok doesn&apos;t tell Vybe which video a draft became once you publish it in the TikTok app.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
