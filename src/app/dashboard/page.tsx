"use client";
// Home: what needs fixing, what's going out this week, unfinished work to pick
// up again, and every post.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { addDays, format, formatDistanceToNow, isSameDay, startOfDay } from "date-fns";
import {
  AlertCircle, ArrowRight, Check, Clapperboard, Clock, Film, Loader2, PenSquare, Plus, Search, Wand2, X,
} from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import Pagination, { usePagination } from "@/components/Pagination";
import PostEditModal, { type EditablePost } from "@/components/PostEditModal";
import { loadComposeDraft } from "@/lib/compose-draft";
import { listDrafts } from "@/lib/edit-drafts";
import { composeHref, nameOf, tone } from "@/lib/post-status";
import { listScans } from "@/lib/saved-scans";
import { cn, parseJsonResponse } from "@/lib/utils";

type Row = { post: EditablePost; account: { username: string } | null };
type Filter = "all" | "scheduled" | "draft" | "published" | "failed";
type Resume = { key: string; href: string; kind: string; title: string; at: number | null; icon: typeof Film; thumb?: string };

const OVERDUE_MS = 20 * 60_000; // the scheduler runs every few minutes; later than this means it's stuck
const timeOf = (p: EditablePost) => new Date(p.scheduledAt).getTime();

/** Unfinished work this browser is holding, newest first. */
function unfinished(userId: number): Resume[] {
  const out: Resume[] = [];
  const post = loadComposeDraft<{ videoTitle?: string; content?: string; mediaUrls?: string[] }>(userId);
  if (post && (post.videoTitle || post.content || post.mediaUrls?.length)) {
    out.push({ key: "compose", href: "/compose", kind: "Unfinished post", title: post.videoTitle || post.content || "Untitled post", at: null, icon: PenSquare });
  }
  const rest: Resume[] = [
    ...listDrafts(userId).map((d) => ({ key: `e${d.id}`, href: `/clips?draft=${encodeURIComponent(d.id)}`, kind: "Edit", title: d.title || "Untitled clip", at: d.savedAt, icon: Clapperboard, thumb: d.thumbnailUrl })),
    ...listScans<{ vod: { title: string; thumbnail: string }; moments: unknown[] }>(userId).map((s) => ({
      key: `s${s.id}`, href: `/auto-clipper?scan=${encodeURIComponent(s.id)}`, kind: `Scan · ${s.data.moments.length} moment${s.data.moments.length === 1 ? "" : "s"}`, title: s.data.vod.title, at: s.savedAt, icon: Wand2, thumb: s.data.vod.thumbnail,
    })),
  ];
  return [...out, ...rest.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))].slice(0, 4);
}

export default function Dashboard() {
  const [rows, setRows] = useState<Row[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const router = useRouter();
  const [accountCount, setAccountCount] = useState<number | null>(null);
  const [broken, setBroken] = useState<{ username: string }[]>([]); // accounts that lost their connection
  const [user, setUser] = useState<{ id: number; name: string | null; email: string } | null>(null);
  const [resume, setResume] = useState<Resume[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<number | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState("");
  const [now, setNow] = useState(() => new Date());

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/posts");
      const data = await parseJsonResponse(res);
      if (!res.ok || !Array.isArray(data)) throw new Error();
      setRows(data); setNow(new Date()); setState("ready");
    } catch {
      setState((s) => (s === "ready" ? s : "error")); // keep showing what we already have
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(load, 0);
    fetch("/api/accounts").then((r) => (r.ok ? r.json() : null)).then((d) => { if (Array.isArray(d)) { setAccountCount(d.length); setBroken(d.filter((a) => a.needsReconnect)); } }).catch(() => {});
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (typeof d?.id !== "number") return;
      setUser(d);
      setResume(unfinished(d.id));
    }).catch(() => {});
    window.addEventListener("focus", load);
    return () => { clearTimeout(t); window.removeEventListener("focus", load); };
  }, [load]);

  async function publishOverdue() {
    setPublishing(true); setPublishError("");
    try {
      const res = await fetch("/api/scheduler", { method: "POST" });
      const data = await parseJsonResponse(res);
      if (!res.ok || data.ok === false) throw new Error();
    } catch {
      setPublishError("Publishing didn't finish. Check the list below before trying again.");
    } finally {
      await load();
      setPublishing(false);
    }
  }

  const by = (s: string) => rows.filter((r) => r.post.status === s);
  const scheduled = by("scheduled").sort((a, b) => timeOf(a.post) - timeOf(b.post));
  const drafts = by("draft"), published = by("published"), failed = by("failed");
  const overdue = scheduled.filter((r) => timeOf(r.post) < now.getTime() - OVERDUE_MS);
  const next = scheduled.find((r) => timeOf(r.post) >= now.getTime());
  const today = startOfDay(now);
  const soonDrafts = drafts.filter((r) => timeOf(r.post) >= now.getTime() && timeOf(r.post) < now.getTime() + 2 * 86_400_000);
  const week = Array.from({ length: 7 }, (_, i) => addDays(today, i)).map((day) => ({
    day,
    list: rows.filter((r) => r.post.status !== "failed" && isSameDay(new Date(r.post.scheduledAt), day)).sort((a, b) => timeOf(a.post) - timeOf(b.post)),
  }));
  const open = rows.find((r) => r.post.id === openId);

  const q = query.trim().toLowerCase();
  const base = filter === "all" ? rows : filter === "scheduled" ? scheduled : by(filter);
  const visible = q ? base.filter((r) => `${nameOf(r.post)} ${r.post.content} ${r.account?.username ?? ""} ${r.post.platform}`.toLowerCase().includes(q)) : base;
  const { pageItems, ...pager } = usePagination(visible, 12);
  const tabs: [Filter, string, number][] = [
    ["all", "All", rows.length], ["scheduled", "Scheduled", scheduled.length], ["draft", "Drafts", drafts.length],
    ["published", "Posted", published.length], ["failed", "Failed", failed.length],
  ];
  function show(f: Filter) {
    setFilter(f); setQuery(""); pager.setPage(1);
    document.getElementById("posts")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const hour = now.getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const firstName = (user?.name?.split(" ")[0] || user?.email?.split("@")[0] || "").trim();

  // First run: three steps, until the first post is planned.
  const steps = [
    { done: (accountCount ?? 0) > 0, href: "/accounts", title: "Connect an account", desc: "YouTube or Instagram" },
    { done: resume.length > 0 || rows.length > 0, href: "/auto-clipper", title: "Make your first clip", desc: "Scan a stream for its best moments" },
    { done: false, href: "/compose", title: "Schedule it", desc: "Pick a time and Vybe posts it for you" },
  ];
  const isNew = state === "ready" && rows.length === 0 && accountCount !== null;
  const nextStep = steps.findIndex((s) => !s.done);

  const card = "bg-d12 border border-white/[0.06] rounded-2xl";
  const h2 = "text-[15px] font-semibold text-white/85";
  return (
    <div className="min-h-full bg-d0a text-white">
      <div className="max-w-6xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <PageHeader
          eyebrow="Dashboard"
          title={<>{greeting}{firstName ? `, ${firstName}` : ""}<span className="text-violet-500">.</span></>}
          description={state !== "ready" ? "Your week at a glance."
            : next ? <>Next post {formatDistanceToNow(new Date(next.post.scheduledAt), { addSuffix: true })}, <span className="text-white/70">{format(new Date(next.post.scheduledAt), "EEE d MMM 'at' HH:mm")}</span></>
              : "Nothing is scheduled yet."}
          actions={
            <Link href="/compose" className="flex items-center gap-2 px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white rounded-lg text-sm font-semibold transition-colors">
              <PenSquare size={14} /> New post
            </Link>
          }
        />

        <div className="space-y-6">
          {state === "error" && (
            <div role="alert" className="flex items-center gap-3 rounded-xl border border-red-500/25 bg-red-500/[0.08] px-4 py-3 text-[13px] text-red-200">
              <AlertCircle size={15} className="flex-shrink-0" /> <span className="flex-1">Your posts couldn&apos;t be loaded. They&apos;re safe; this is a connection problem.</span>
              <button type="button" onClick={() => { setState("loading"); void load(); }} className="font-semibold text-white hover:underline">Try again</button>
            </div>
          )}

          {(broken.length > 0 || failed.length > 0 || overdue.length > 0 || soonDrafts.length > 0) && (
            <section aria-label="Needs attention" className="space-y-2">
              {broken.length > 0 && (
                <Notice tone="red" icon={AlertCircle} action="Reconnect" onAction={() => router.push("/accounts")}>
                  {broken.length === 1 ? `@${broken[0].username.replace(/^@/, "")} lost its connection, so nothing can post there.` : `${broken.length} accounts lost their connection, so nothing can post there.`}
                </Notice>
              )}
              {failed.length > 0 && (
                <Notice tone="red" icon={AlertCircle} action="Fix it" onAction={() => (failed.length === 1 ? setOpenId(failed[0].post.id) : show("failed"))}>
                  {failed.length === 1 ? <>“{nameOf(failed[0].post)}” didn&apos;t go out.</> : `${failed.length} posts didn't go out.`}
                </Notice>
              )}
              {overdue.length > 0 && (
                <Notice tone="amber" icon={Clock} action={publishing ? "Publishing…" : "Publish now"} busy={publishing} onAction={publishOverdue}>
                  {overdue.length === 1 ? "1 post should have gone out by now." : `${overdue.length} posts should have gone out by now.`}
                  {publishError && <span className="block text-red-300 mt-0.5">{publishError}</span>}
                </Notice>
              )}
              {soonDrafts.length > 0 && (
                <Notice tone="blue" icon={PenSquare} action="Review" onAction={() => (soonDrafts.length === 1 ? setOpenId(soonDrafts[0].post.id) : show("draft"))}>
                  {soonDrafts.length === 1 ? "1 draft is planned for the next 2 days. It won't post until you schedule it." : `${soonDrafts.length} drafts are planned for the next 2 days. They won't post until you schedule them.`}
                </Notice>
              )}
            </section>
          )}

          {isNew && (
            <section className={cn(card, "p-5 sm:p-6")} aria-label="Get started">
              <h2 className={cn(h2, "mb-4")}>Get your first clip out</h2>
              <ol className="grid sm:grid-cols-3 gap-3">
                {steps.map((s, i) => (
                  <li key={s.href}>
                    <Link href={s.href} className={cn("h-full flex items-start gap-3 rounded-xl border p-4 transition-colors",
                      i === nextStep ? "border-violet-500/50 bg-violet-600/[0.1] hover:bg-violet-600/[0.16]" : "border-white/[0.07] hover:border-white/[0.16]")}>
                      <span className={cn("w-6 h-6 rounded-full flex items-center justify-center text-[12px] font-bold flex-shrink-0", s.done ? "bg-emerald-500/20 text-emerald-300" : "bg-white/[0.08] text-white/75")}>
                        {s.done ? <Check size={13} /> : i + 1}
                      </span>
                      <span>
                        <span className={cn("block text-sm font-semibold", s.done ? "text-white/55 line-through" : "text-white/90")}>{s.title}</span>
                        <span className="block text-[12px] text-white/55 mt-0.5">{s.desc}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {!isNew && state !== "error" && (
            <section aria-label="Next 7 days">
              <div className="flex items-center justify-between mb-3">
                <h2 className={h2}>Next 7 days</h2>
                <Link href="/calendar" className="flex items-center gap-1 text-[13px] text-violet-300 hover:text-violet-200">Open calendar <ArrowRight size={13} /></Link>
              </div>
              <div className="flex lg:grid lg:grid-cols-7 gap-2 overflow-x-auto pb-1 -mx-4 px-4 scroll-px-4 sm:mx-0 sm:px-0 sm:scroll-px-0 snap-x">
                {week.map(({ day, list }, i) => (
                  <div key={day.toISOString()} className={cn(card, "rounded-xl p-2.5 w-[138px] lg:w-auto min-w-0 flex-shrink-0 snap-start min-h-[128px] flex flex-col", i === 0 && "border-violet-500/35")}>
                    <p className="text-[12px] mb-2"><span className="font-semibold text-white/80">{i === 0 ? "Today" : format(day, "EEE")}</span> <span className="text-white/50">{format(day, "d MMM")}</span></p>
                    {state === "loading" ? <div className="h-6 rounded-md bg-white/[0.04] animate-pulse" /> : (
                      <div className="space-y-1 flex-1 flex flex-col">
                        {list.slice(0, 3).map(({ post }) => (
                          <button key={post.id} type="button" onClick={() => setOpenId(post.id)} title={`${tone(post.status).label} · ${nameOf(post)}`}
                            className={cn("w-full flex items-center gap-1.5 px-1.5 py-1 rounded-md text-left text-[11px] leading-tight hover:brightness-125 transition", tone(post.status).chip)}>
                            <BrandIcon platform={post.platform} size={11} className="flex-shrink-0" />
                            <span className="tabular-nums flex-shrink-0">{format(new Date(post.scheduledAt), "HH:mm")}</span>
                            <span className="truncate opacity-80">{nameOf(post)}</span>
                          </button>
                        ))}
                        {list.length > 3 && <Link href="/calendar" className="text-[11px] text-white/55 hover:text-white px-1.5">+{list.length - 3} more</Link>}
                        {list.length === 0 && (
                          <Link href={composeHref(day)} aria-label={`Plan a post for ${format(day, "EEEE d MMMM")}`}
                            className="flex-1 flex items-center justify-center gap-1 rounded-lg border border-dashed border-white/[0.12] text-[12px] text-white/50 hover:text-violet-200 hover:border-violet-500/50 transition-colors">
                            <Plus size={12} /> Plan
                          </Link>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {resume.length > 0 && (
            <section aria-label="Pick up where you left off">
              <h2 className={cn(h2, "mb-3")}>Pick up where you left off</h2>
              <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {resume.map((r) => (
                  <Link key={r.key} href={r.href} className={cn(card, "rounded-xl p-2.5 flex items-center gap-3 min-w-0 hover:border-white/[0.18] transition-colors")}>
                    <span className="relative w-14 h-11 rounded-lg bg-white/[0.05] overflow-hidden flex items-center justify-center flex-shrink-0">
                      <r.icon size={16} className="text-white/50" />
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      {r.thumb && <img src={r.thumb} alt="" onError={(e) => { e.currentTarget.style.display = "none"; }} className="absolute inset-0 w-full h-full object-cover" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-white/85 truncate">{r.title}</span>
                      <span className="block text-[11px] text-white/50 truncate">{r.kind}{r.at ? ` · ${formatDistanceToNow(r.at, { addSuffix: true })}` : ""}</span>
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          )}

          {!isNew && (
            <section id="posts" aria-label="All posts" className={cn(card, "overflow-hidden scroll-mt-4")}>
              <div className="px-4 sm:px-5 py-3 border-b border-white/[0.06] flex flex-wrap items-center gap-2">
                <div className="flex gap-1 overflow-x-auto max-w-full" role="radiogroup" aria-label="Show">
                  {tabs.map(([id, label, n]) => (
                    <button key={id} type="button" role="radio" aria-checked={filter === id} onClick={() => { setFilter(id); pager.setPage(1); }}
                      className={cn("h-8 flex items-center gap-1.5 px-3 rounded-lg text-[13px] font-medium whitespace-nowrap transition-colors",
                        filter === id ? "bg-white/[0.11] text-white" : "text-white/55 hover:text-white/85 hover:bg-white/[0.04]")}>
                      {label} <span className={cn("text-[11px] tabular-nums", id === "failed" && n > 0 ? "text-red-300" : "text-white/50")}>{n}</span>
                    </button>
                  ))}
                </div>
                <div className="relative w-full sm:w-56 sm:ml-auto">
                  <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-white/45 pointer-events-none" />
                  <input value={query} onChange={(e) => { setQuery(e.target.value); pager.setPage(1); }} placeholder="Search posts" aria-label="Search posts"
                    className="w-full h-9 bg-white/[0.04] border border-white/[0.08] rounded-lg pl-8 pr-8 text-[13px] text-white/85 placeholder:text-white/45 outline-none focus:border-violet-500/50" />
                  {query && <button type="button" aria-label="Clear search" onClick={() => setQuery("")} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-white/50 hover:text-white"><X size={13} /></button>}
                </div>
              </div>

              {state === "loading" ? (
                <div className="p-4 space-y-2" aria-label="Loading posts">{[0, 1, 2].map((i) => <div key={i} className="h-14 rounded-lg bg-white/[0.03] animate-pulse" />)}</div>
              ) : visible.length === 0 ? (
                <p className="px-6 py-12 text-center text-white/55 text-sm">
                  {q ? `Nothing matches “${query.trim()}”.` : filter === "failed" ? "No failed posts." : filter === "all" ? "Posts will show up here." : `No ${tabs.find((t) => t[0] === filter)?.[1].toLowerCase()} posts.`}
                </p>
              ) : (
                <>
                  <ul className="divide-y divide-white/[0.04]">
                    {pageItems.map(({ post, account }) => (
                      <li key={post.id}>
                        <button type="button" onClick={() => setOpenId(post.id)} className="w-full flex items-center gap-3 px-4 sm:px-5 py-3 text-left hover:bg-white/[0.03] transition-colors">
                          <span className="w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.07] flex items-center justify-center flex-shrink-0"><BrandIcon platform={post.platform} size={16} /></span>
                          <span className="flex-1 min-w-0">
                            <span className="block text-sm text-white/85 font-medium truncate">{nameOf(post)}</span>
                            <span className={cn("block text-[12px] truncate mt-0.5", post.status === "failed" ? "text-red-300/90" : "text-white/50")}>
                              {post.status === "failed" && post.errorMessage ? post.errorMessage : `@${account?.username.replace(/^@/, "") ?? "unknown"} · ${format(new Date(post.scheduledAt), "d MMM yyyy, HH:mm")}`}
                            </span>
                          </span>
                          <span className={cn("text-[11px] font-medium px-2 py-0.5 rounded-full flex-shrink-0", tone(post.status).chip)}>{tone(post.status).label}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  <Pagination pager={pager} />
                </>
              )}
            </section>
          )}
        </div>
      </div>
      {open && <PostEditModal key={open.post.id} post={open.post} username={open.account?.username} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}

const NOTICE = {
  red: "border-red-500/30 bg-red-500/[0.08] text-red-100",
  amber: "border-amber-500/30 bg-amber-500/[0.08] text-amber-100",
  blue: "border-sky-500/25 bg-sky-500/[0.07] text-sky-100",
};
function Notice({ tone: t, icon: Icon, action, onAction, busy, children }: {
  tone: keyof typeof NOTICE; icon: typeof Film; action: string; onAction: () => void; busy?: boolean; children: React.ReactNode;
}) {
  return (
    <div className={cn("flex items-center gap-3 rounded-xl border pl-4 pr-2 py-2 text-[13px]", NOTICE[t])}>
      <Icon size={15} className="flex-shrink-0 opacity-80" />
      <p className="flex-1 min-w-0 leading-snug">{children}</p>
      <button type="button" onClick={onAction} disabled={busy} className="flex items-center gap-1.5 h-8 px-3 rounded-lg bg-white/[0.1] hover:bg-white/[0.17] font-semibold text-white whitespace-nowrap disabled:opacity-60 transition-colors">
        {busy && <Loader2 size={12} className="animate-spin" />}{action}
      </button>
    </div>
  );
}
