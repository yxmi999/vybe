"use client";
import { useState } from "react";
import { ArrowDown, ArrowUp, Download, ExternalLink, Search, TrendingUp } from "lucide-react";
import { format } from "date-fns";
import { BrandIcon } from "@/components/BrandIcon";
import Pagination, { usePagination } from "@/components/Pagination";
import { formatMoney } from "@/lib/campaigns";
import { toCsv } from "@/lib/analytics-view";
import { VERDICTS } from "@/lib/performance";
import { PLATFORM_LABEL } from "@/lib/post-targets";
import { cn } from "@/lib/utils";
import { CampaignSelect, type Campaign } from "./Campaigns";
import { VerdictBadge } from "./GoalCheck";
import { fmt, type Video } from "./types";

type SortKey = "at" | "views" | "likes" | "comments" | "shares" | "rate" | "revenue";
const COLUMNS: { key: SortKey; label: string; title?: string }[] = [
  { key: "views", label: "Views" }, { key: "likes", label: "Likes" }, { key: "comments", label: "Comments" }, { key: "shares", label: "Shares" },
  { key: "rate", label: "Eng. rate", title: "Likes, comments and shares for every 100 views" },
];

function exportCsv(videos: Video[]) {
  const rows = videos.map((v) => [
    v.title, PLATFORM_LABEL[v.platform] ?? v.platform, v.username, v.at ? format(v.at, "yyyy-MM-dd HH:mm") : "", v.views, v.likes, v.comments, v.shares ?? "",
    Number(v.rate.toFixed(2)), v.result ? VERDICTS[v.result.verdict].label : "", v.campaign?.name ?? "", v.campaign ? Number(v.revenue.toFixed(2)) : "", v.campaign?.currency ?? "", v.url ?? "",
  ]);
  const csv = toCsv([["Title", "Platform", "Account", "Published", "Views", "Likes", "Comments", "Shares", "Engagement rate %", "Result", "Campaign", "Est. revenue", "Currency", "Link"], ...rows]);
  const href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href, download: `vybe-analytics-${format(new Date(), "yyyy-MM-dd")}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function PostTable({ videos, campaigns, missing, emptyText, onAssigned }: {
  videos: Video[]; campaigns: Campaign[]; missing: Set<number>; emptyText: string;
  onAssigned: (postId: number, campaignId: number | null) => void;
}) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "at", desc: true });
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = videos
    .filter((v) => !q || `${v.title} ${v.username} ${v.campaign?.name ?? ""}`.toLowerCase().includes(q))
    .sort((a, b) => ((a[sort.key] ?? -1) - (b[sort.key] ?? -1)) * (sort.desc ? -1 : 1) || b.at - a.at);
  const { pageItems, ...pager } = usePagination(shown, 20);
  const money = campaigns.length > 0;
  const sortBy = (key: SortKey) => { setSort((s) => ({ key, desc: s.key === key ? !s.desc : true })); pager.setPage(1); };

  const th = (key: SortKey, label: string, title?: string) => (
    <th key={key} scope="col" aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"} className={cn("pl-3 py-2 text-right", key === "revenue" ? "pr-5" : "pr-3")}>
      <button type="button" title={title} onClick={() => sortBy(key)}
        className={cn("inline-flex items-center gap-1 py-1 text-[11px] font-medium whitespace-nowrap hover:text-white/80", sort.key === key ? "text-white/80" : "text-white/40")}>
        {sort.key === key && (sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}{label}
      </button>
    </th>
  );
  const title = (v: Video) => (
    <div className="flex items-start gap-2.5 min-w-0">
      <span className="mt-0.5 flex-shrink-0" title={PLATFORM_LABEL[v.platform]}><BrandIcon platform={v.platform} size={15} /></span>
      <div className="min-w-0 flex-1">
        {v.url
          ? <a href={v.url} target="_blank" rel="noopener noreferrer" title={v.platform === "instagram" ? "Open the profile on Instagram" : `Open on ${PLATFORM_LABEL[v.platform] ?? v.platform}`}
              className="group flex items-center gap-1.5 text-[13px] font-medium text-white/80 hover:text-white">
              <span className="truncate">{v.title}</span><ExternalLink size={12} className="flex-shrink-0 text-white/30 group-hover:text-white/70" />
            </a>
          : <p className="text-[13px] font-medium text-white/80 truncate">{v.title}</p>}
        <p className="text-[11px] text-white/40 truncate mt-0.5">@{v.username.replace(/^@/, "")}{v.at ? ` · ${format(v.at, "MMM d, HH:mm")}` : ""}</p>
        {missing.has(v.id) && <p className="text-[11px] text-amber-300/80 mt-0.5">Not found on {PLATFORM_LABEL[v.platform] ?? v.platform} any more. These are its last numbers.</p>}
      </div>
    </div>
  );
  const views = (v: Video) => <span title={v.platform === "instagram" && v.reach ? `Reached ${v.reach.toLocaleString()} accounts` : undefined}>{v.views.toLocaleString()}</span>;
  const shares = (v: Video) => v.shares == null ? <span className="text-white/25" title="YouTube doesn't share this number">–</span> : v.shares.toLocaleString();

  return (
    <section aria-label="Posts" className="bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden">
      <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.05] flex flex-wrap items-center gap-2.5">
        <h2 className="text-[15px] font-semibold text-white/85 mr-auto">Posts <span className="text-white/35 font-normal tabular-nums">{shown.length}</span></h2>
        <label className="relative flex-1 min-w-[130px] sm:flex-none sm:w-52">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/30" />
          <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); pager.setPage(1); }} placeholder="Search posts" aria-label="Search posts"
            className="w-full pl-8 pr-2 py-1.5 rounded-lg bg-white/[0.04] border border-white/[0.08] text-[12px] text-white/85 placeholder:text-white/30 outline-none focus:border-violet-500/60" />
        </label>
        <select value={sort.key} onChange={(e) => { setSort({ key: e.target.value as SortKey, desc: true }); pager.setPage(1); }} aria-label="Sort posts"
          className="sm:hidden bg-white/[0.04] border border-white/[0.08] text-white/70 rounded-lg px-2 py-1.5 text-[12px] outline-none">
          <option value="at" className="bg-d12">Newest</option>
          {COLUMNS.map((c) => <option key={c.key} value={c.key} className="bg-d12">{c.label}</option>)}
          {money && <option value="revenue" className="bg-d12">Revenue</option>}
        </select>
        <button type="button" onClick={() => exportCsv(shown)} disabled={!shown.length} title="Download these posts as a spreadsheet (CSV)"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] hover:bg-white/[0.08] text-white/65 text-[12px] font-medium disabled:opacity-40">
          <Download size={12} /> Export
        </button>
      </div>

      {shown.length === 0 ? (
        <div className="px-6 py-14 text-center">
          <TrendingUp size={26} className="mx-auto text-white/15 mb-3" />
          <p className="text-white/50 text-sm">{q && videos.length ? `No posts match “${query.trim()}”.` : emptyText}</p>
        </div>
      ) : (
        <>
          <ul className="sm:hidden divide-y divide-white/[0.05]">
            {pageItems.map((v) => (
              <li key={v.id} className="px-4 py-3.5 space-y-2.5">
                {title(v)}
                <dl className="grid grid-cols-5 gap-1 text-center">
                  {[["Views", fmt(v.views)], ["Likes", fmt(v.likes)], ["Comments", fmt(v.comments)], ["Shares", v.shares == null ? "–" : fmt(v.shares)], ["Eng.", `${v.rate.toFixed(1)}%`]].map(([k, x]) => (
                    <div key={k} className="flex flex-col-reverse min-w-0"><dt className="text-[10px] text-white/40 truncate">{k}</dt><dd className="text-[13px] font-semibold text-white/85 tabular-nums">{x}</dd></div>
                  ))}
                </dl>
                <VerdictBadge result={v.result} toQualify={v.toQualify} />
                {money && (
                  <div className="flex items-center justify-between gap-2">
                    <CampaignSelect postId={v.id} value={v.campaignId} campaigns={campaigns} onAssigned={onAssigned} />
                    <span className="text-sm font-semibold text-white/85 tabular-nums">{v.campaign ? formatMoney(v.revenue, v.campaign.currency) : "–"}</span>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <div className="overflow-x-auto hidden sm:block">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-white/[0.05]">
                  <th scope="col" aria-sort={sort.key === "at" ? (sort.desc ? "descending" : "ascending") : "none"} className="pl-5 pr-3 py-2 text-left">
                    <button type="button" onClick={() => sortBy("at")} className={cn("inline-flex items-center gap-1 py-1 text-[11px] font-medium hover:text-white/80", sort.key === "at" ? "text-white/80" : "text-white/40")}>
                      Post {sort.key === "at" && (sort.desc ? "(newest)" : "(oldest)")}
                    </button>
                  </th>
                  {COLUMNS.map((c) => th(c.key, c.label, c.title))}
                  <th scope="col" className="px-3 py-2 text-right text-[11px] font-medium text-white/40">Result</th>
                  {money && th("revenue", "Revenue")}
                </tr>
              </thead>
              <tbody>
                {pageItems.map((v) => (
                  <tr key={v.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02] text-white/70 tabular-nums">
                    <td className="pl-5 pr-3 py-3 w-full min-w-[200px] max-w-[260px]">{title(v)}</td>
                    <td className="px-3 py-3 text-right font-semibold text-white/90">{views(v)}</td>
                    <td className="px-3 py-3 text-right">{v.likes.toLocaleString()}</td>
                    <td className="px-3 py-3 text-right">{v.comments.toLocaleString()}</td>
                    <td className="px-3 py-3 text-right">{shares(v)}</td>
                    <td className="px-3 py-3 text-right">{v.rate.toFixed(1)}%</td>
                    <td className="px-3 py-3 text-right"><VerdictBadge result={v.result} toQualify={v.toQualify} /></td>
                    {money && (
                      <td className="pl-3 pr-5 py-3 text-right">
                        <span className="block mb-1 font-semibold text-white/90">{v.campaign ? formatMoney(v.revenue, v.campaign.currency) : <span className="text-white/25">–</span>}</span>
                        <CampaignSelect postId={v.id} value={v.campaignId} campaigns={campaigns} onAssigned={onAssigned} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination pager={pager} />
        </>
      )}
    </section>
  );
}
