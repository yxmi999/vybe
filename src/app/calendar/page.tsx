"use client";
// The month at a glance. Click a post to open it, drag it to another day to
// move it, or press + on a day to compose for that date.
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  addHours, addMonths, eachDayOfInterval, endOfMonth, endOfWeek, format, isBefore, isSameDay, isSameMonth,
  startOfDay, startOfHour, startOfMonth, startOfWeek, subMonths,
} from "date-fns";
import { AlertCircle, ChevronLeft, ChevronRight, Loader2, Plus, X } from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import PostEditModal, { type EditablePost } from "@/components/PostEditModal";
import { PLATFORM_LABEL } from "@/lib/post-targets";
import { postLabel } from "@/lib/post-title";
import { cn, parseJsonResponse } from "@/lib/utils";

type Row = { post: EditablePost; account: { username: string } | null };

const TONE: Record<string, { chip: string; dot: string; label: string }> = {
  scheduled: { chip: "bg-sky-500/20 text-sky-100", dot: "bg-sky-400", label: "Scheduled" },
  publishing: { chip: "bg-violet-500/25 text-violet-100", dot: "bg-violet-400", label: "Going out" },
  published: { chip: "bg-emerald-500/20 text-emerald-100", dot: "bg-emerald-400", label: "Posted" },
  failed: { chip: "bg-rose-500/20 text-rose-100", dot: "bg-rose-400", label: "Failed" },
  draft: { chip: "bg-white/[0.09] text-white/70 border border-dashed border-white/15", dot: "bg-white/40", label: "Draft" },
};
const tone = (s: string) => TONE[s] ?? TONE.draft;
const movable = (s: string) => s === "scheduled" || s === "draft";
const nameOf = (p: EditablePost) => postLabel(p) || "Untitled post";

async function send(id: number, scheduledAt: string) {
  const res = await fetch("/api/posts", {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, scheduledAt }),
  });
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(data.error ?? "Couldn't move this post");
}

/** Compose link for a day: noon, or the next hour when noon has passed. */
function composeHref(day: Date) {
  const noon = new Date(day); noon.setHours(12, 0, 0, 0);
  const now = new Date();
  const at = noon > now ? noon : startOfHour(addHours(now, 1));
  return `/compose?date=${format(at, "yyyy-MM-dd")}&time=${format(at, "HH:mm")}`;
}

export default function CalendarPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [current, setCurrent] = useState(() => new Date());
  const [selected, setSelected] = useState<Date | null>(() => new Date());
  const [platform, setPlatform] = useState("all");
  const [openId, setOpenId] = useState<number | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const [overDay, setOverDay] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean; undo?: () => void } | null>(null);

  // Counts moves starting and finishing. A refresh that overlapped one may hold
  // the old date, so its answer is dropped.
  const moves = useRef(0);
  const load = useCallback(async () => {
    const before = moves.current;
    try {
      const res = await fetch("/api/posts");
      const data = await parseJsonResponse(res);
      if (!res.ok || !Array.isArray(data)) throw new Error();
      if (moves.current === before) setRows(data);
      setState("ready");
    } catch {
      setState((s) => (s === "ready" ? s : "error")); // keep showing what we already have
    }
  }, []);
  useEffect(() => {
    const t = setTimeout(load, 0);
    window.addEventListener("focus", load); // posts go out while the tab is in the background
    return () => { clearTimeout(t); window.removeEventListener("focus", load); };
  }, [load]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 7000);
    return () => clearTimeout(t);
  }, [notice]);

  const platforms = [...new Set(rows.map((r) => r.post.platform))];
  const shown = platform === "all" ? rows : rows.filter((r) => r.post.platform === platform);
  const byTime = [...shown].sort((a, b) => a.post.scheduledAt.localeCompare(b.post.scheduledAt));
  const forDay = (d: Date) => byTime.filter((r) => isSameDay(new Date(r.post.scheduledAt), d));
  const month = shown.filter((r) => isSameMonth(new Date(r.post.scheduledAt), current));
  const count = (s: string) => month.filter((r) => r.post.status === s).length;
  const days = eachDayOfInterval({
    start: startOfWeek(startOfMonth(current), { weekStartsOn: 1 }),
    end: endOfWeek(endOfMonth(current), { weekStartsOn: 1 }),
  });
  const today = startOfDay(new Date());
  const open = rows.find((r) => r.post.id === openId);
  const selectedRows = selected ? forDay(selected) : [];

  async function moveTo(id: number, iso: string, undoable = true) {
    const was = rows.find((r) => r.post.id === id)?.post.scheduledAt;
    if (!was) return;
    const place = (at: string) => setRows((rs) => rs.map((r) => (r.post.id === id ? { ...r, post: { ...r.post, scheduledAt: at } } : r)));
    moves.current++;
    place(iso);
    try {
      await send(id, iso);
      moves.current++;
      setNotice({ text: `Moved to ${format(new Date(iso), "EEE d MMM, HH:mm")}`, undo: undoable ? () => void moveTo(id, was, false) : undefined });
    } catch (e) {
      moves.current++;
      place(was);
      setNotice({ bad: true, text: e instanceof Error && !(e instanceof TypeError) ? e.message : "No connection, so the post wasn't moved." });
      void load();
    }
  }
  function dropOn(day: Date) {
    const row = rows.find((r) => r.post.id === dragId);
    setDragId(null); setOverDay(null);
    if (!row) return;
    const from = new Date(row.post.scheduledAt);
    if (isSameDay(from, day)) return;
    const to = new Date(day); to.setHours(from.getHours(), from.getMinutes(), 0, 0);
    if (to.getTime() <= new Date().getTime()) {
      setNotice({ bad: true, text: `${format(to, "HH:mm")} has already passed on that day. Open the post to pick another time.` });
      return;
    }
    void moveTo(row.post.id, to.toISOString());
  }

  const nav = "p-2 hover:bg-white/[0.06] rounded-lg text-white/55 hover:text-white/85 transition-colors";
  return (
    <div className="min-h-full bg-d0a text-white">
      <div className="max-w-6xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <PageHeader
          eyebrow="Calendar" title="Your schedule"
          description={state === "ready" ? (
            <span className="flex items-center flex-wrap gap-x-3 gap-y-1">
              <span>{month.length} post{month.length !== 1 ? "s" : ""} in {format(current, "MMMM")}</span>
              {(["scheduled", "draft", "published", "failed"] as const).filter((s) => count(s) > 0).map((s) => (
                <span key={s} className="inline-flex items-center gap-1.5"><span className={cn("w-1.5 h-1.5 rounded-full", tone(s).dot)} />{count(s)} {tone(s).label.toLowerCase()}</span>
              ))}
            </span>
          ) : "Everything you have planned, posted and drafted."}
          actions={
            <Link href="/compose" className="flex items-center gap-2 px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white rounded-lg text-sm font-semibold transition-colors self-start">
              <Plus size={14} /> New post
            </Link>
          }
        />

        {state === "error" && (
          <div role="alert" className="mb-4 flex items-center gap-3 rounded-xl border border-red-500/25 bg-red-500/[0.08] px-4 py-3 text-[13px] text-red-200">
            <AlertCircle size={15} className="flex-shrink-0" /> <span className="flex-1">Your posts couldn&apos;t be loaded. They&apos;re safe; this is a connection problem.</span>
            <button type="button" onClick={() => { setState("loading"); void load(); }} className="font-semibold text-white hover:underline">Try again</button>
          </div>
        )}

        <div className="bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 px-3 sm:px-5 py-3 border-b border-white/[0.05]">
            <h2 className="font-semibold text-white/85 text-base mr-auto flex items-center gap-2">
              {format(current, "MMMM yyyy")} {state === "loading" && <Loader2 size={14} className="animate-spin text-white/45" />}
            </h2>
            {platforms.length > 1 && (
              <div className="flex gap-1 mr-2" role="radiogroup" aria-label="Show platform">
                {["all", ...platforms].map((p) => (
                  <button key={p} type="button" role="radio" aria-checked={platform === p} aria-label={p === "all" ? "All platforms" : PLATFORM_LABEL[p] ?? p} title={p === "all" ? "All platforms" : PLATFORM_LABEL[p] ?? p}
                    onClick={() => setPlatform(p)}
                    className={cn("h-8 min-w-8 px-2 flex items-center justify-center rounded-lg text-[12px] font-medium transition-colors", platform === p ? "bg-white/[0.12] text-white" : "text-white/50 hover:bg-white/[0.05]")}>
                    {p === "all" ? "All" : <BrandIcon platform={p} size={13} />}
                  </button>
                ))}
              </div>
            )}
            <button type="button" onClick={() => { setCurrent(new Date()); setSelected(new Date()); }} className="px-2.5 py-2 text-[12px] font-medium text-white/60 hover:text-white/90 hover:bg-white/[0.06] rounded-lg">Today</button>
            <button type="button" aria-label="Previous month" onClick={() => setCurrent(subMonths(current, 1))} className={nav}><ChevronLeft size={16} /></button>
            <button type="button" aria-label="Next month" onClick={() => setCurrent(addMonths(current, 1))} className={nav}><ChevronRight size={16} /></button>
          </div>

          <div className="grid grid-cols-7 border-b border-white/[0.04]">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
              <div key={d} className="py-2.5 text-center text-[11px] font-medium text-white/50">{d}</div>
            ))}
          </div>

          <div className="grid grid-cols-7">
            {days.map((day) => {
              const list = forDay(day);
              const key = format(day, "yyyy-MM-dd");
              const past = isBefore(day, today);
              const isNow = isSameDay(day, today);
              const isSelected = !!selected && isSameDay(day, selected);
              return (
                <div key={key} data-day={key}
                  onClick={() => setSelected(day)}
                  onDragOver={(e) => { if (dragId != null && !past) { e.preventDefault(); if (overDay !== key) setOverDay(key); } }}
                  onDrop={(e) => { e.preventDefault(); dropOn(day); }}
                  className={cn(
                    "group relative min-w-0 min-h-[64px] sm:min-h-[112px] p-1 sm:p-2 border-b border-r border-white/[0.04] [&:nth-child(7n)]:border-r-0 cursor-pointer transition-colors",
                    overDay === key && dragId != null ? "bg-violet-600/20 ring-2 ring-inset ring-violet-400/60"
                      : isSelected ? "bg-violet-600/10 ring-1 ring-inset ring-violet-500/40" : "hover:bg-white/[0.025]",
                    !isSameMonth(day, current) && "opacity-45",
                    dragId != null && past && "opacity-25",
                  )}>
                  <div className="flex items-center justify-between mb-1">
                    <button type="button" aria-pressed={isSelected} aria-label={`${format(day, "EEEE d MMMM")}, ${list.length} post${list.length === 1 ? "" : "s"}`}
                      className={cn("text-xs font-semibold w-6 h-6 rounded-full tabular-nums", isNow ? "bg-violet-600 text-white" : "text-white/65")}>
                      {format(day, "d")}
                    </button>
                    {!past && (
                      <Link href={composeHref(day)} onClick={(e) => e.stopPropagation()} aria-label={`New post on ${format(day, "d MMMM")}`} title="New post"
                        className="hidden sm:flex hover-reveal w-6 h-6 items-center justify-center rounded-md bg-violet-600/25 hover:bg-violet-600/50 text-violet-200 transition">
                        <Plus size={12} />
                      </Link>
                    )}
                  </div>
                  {/* Phones: dots here, the full list below. */}
                  <div className="flex sm:hidden flex-wrap gap-1 px-1">
                    {list.slice(0, 6).map(({ post }) => <span key={post.id} className={cn("w-1.5 h-1.5 rounded-full", tone(post.status).dot)} />)}
                  </div>
                  <div className="hidden sm:block space-y-1">
                    {list.slice(0, 3).map(({ post, account }) => (
                      <button key={post.id} type="button" draggable={movable(post.status)}
                        onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(post.id)); setDragId(post.id); }}
                        onDragEnd={() => { setDragId(null); setOverDay(null); }}
                        onClick={(e) => { e.stopPropagation(); setSelected(day); setOpenId(post.id); }}
                        title={`${tone(post.status).label} · @${account?.username ?? "unknown"} · ${nameOf(post)}`}
                        className={cn("w-full flex items-center gap-1.5 px-1.5 py-1 rounded-md text-left text-[11px] leading-tight hover:brightness-125 transition", tone(post.status).chip,
                          movable(post.status) && "cursor-grab active:cursor-grabbing", dragId === post.id && "opacity-40")}>
                        <BrandIcon platform={post.platform} size={11} className="flex-shrink-0" />
                        <span className="tabular-nums opacity-80 flex-shrink-0">{format(new Date(post.scheduledAt), "HH:mm")}</span>
                        <span className="truncate">{nameOf(post)}</span>
                      </button>
                    ))}
                    {list.length > 3 && <p className="text-[11px] text-white/55 px-1.5">+{list.length - 3} more</p>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <p className="hidden sm:block mt-2.5 text-[12px] text-white/50">Click a post to edit it, or drag it to another day to move it.</p>

        {selected && (
          <section className="mt-4 bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden" aria-label={format(selected, "EEEE d MMMM")}>
            <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.05] flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-white/80">
                {format(selected, "EEEE d MMMM")} <span className="text-white/50 font-normal">· {selectedRows.length} post{selectedRows.length !== 1 ? "s" : ""}</span>
              </h2>
              {!isBefore(selected, today) && (
                <Link href={composeHref(selected)} className="flex items-center gap-1.5 text-[13px] font-medium text-violet-300 hover:text-violet-200 px-3 py-1.5 rounded-lg hover:bg-violet-500/10">
                  <Plus size={13} /> Add post
                </Link>
              )}
            </div>
            {selectedRows.length === 0 ? (
              <p className="px-6 py-8 text-center text-white/50 text-sm">{state === "loading" ? "Loading…" : isBefore(selected, today) ? "Nothing went out this day." : "Nothing planned yet."}</p>
            ) : (
              <ul className="divide-y divide-white/[0.04]">
                {selectedRows.map(({ post, account }) => (
                  <li key={post.id}>
                    <button type="button" onClick={() => setOpenId(post.id)} className="w-full flex items-center gap-3 px-4 sm:px-5 py-3.5 text-left hover:bg-white/[0.03] transition-colors">
                      <span className="text-[13px] tabular-nums text-white/70 w-11 flex-shrink-0">{format(new Date(post.scheduledAt), "HH:mm")}</span>
                      <BrandIcon platform={post.platform} size={16} className="flex-shrink-0" />
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm text-white/85 truncate">{nameOf(post)}</span>
                        <span className={cn("block text-[12px] truncate", post.status === "failed" ? "text-red-300/90" : "text-white/50")}>
                          {post.status === "failed" && post.errorMessage ? post.errorMessage : `@${account?.username ?? "unknown"}`}
                        </span>
                      </span>
                      <span className={cn("text-[11px] px-2 py-0.5 rounded-full font-medium flex-shrink-0", tone(post.status).chip)}>{tone(post.status).label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      {notice && (
        <div role="status" className={cn("fixed bottom-5 left-1/2 -translate-x-1/2 z-40 w-max max-w-[92vw] flex items-center gap-3 rounded-xl border px-4 py-3 text-[13px] shadow-2xl bg-d14", notice.bad ? "border-red-500/40 text-red-200" : "border-white/[0.12] text-white/85")}>
          <span>{notice.text}</span>
          {notice.undo && <button type="button" onClick={notice.undo} className="font-semibold text-violet-300 hover:text-violet-200">Undo</button>}
          <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)} className="text-white/50 hover:text-white"><X size={14} /></button>
        </div>
      )}
      {open && <PostEditModal key={open.post.id} post={open.post} username={open.account?.username} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}
