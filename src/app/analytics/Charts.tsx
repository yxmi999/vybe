"use client";
import { useState } from "react";
import { format } from "date-fns";
import { bestSlot, niceMax, postingTimes, viewsByDate, type Period, type Timed } from "@/lib/analytics-view";
import { cn } from "@/lib/utils";
import { fmt } from "./types";

const card = "min-w-0 bg-d12 border border-white/[0.06] rounded-2xl p-4 sm:p-5";

/** Views grouped by when each video was posted. */
export function ViewsChart({ videos, period, now }: { videos: Timed[]; period: Period; now: number }) {
  const [active, setActive] = useState<number | null>(null);
  const { unit, buckets } = viewsByDate(videos, period, now);
  if (!buckets.length) return null;
  const top = niceMax(Math.max(...buckets.map((b) => b.views)));
  const every = Math.ceil(buckets.length / 6);
  const cur = active != null ? buckets[active] : undefined;
  const move = (e: React.KeyboardEvent) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    setActive((i) => Math.max(0, Math.min(buckets.length - 1, (i ?? (d > 0 ? -1 : buckets.length)) + d)));
  };

  return (
    <section className={card} aria-label="Views by posting date">
      <h2 className="text-[15px] font-semibold text-white/85">Views by {unit} posted</h2>
      <p className="text-[12px] text-white/40 mt-0.5 mb-5">Total views today of the videos you posted each {unit}</p>
      <div className="flex gap-2.5">
        <div className="relative w-9 h-40 text-[10px] text-white/40 tabular-nums" aria-hidden>
          {[1, 0.5, 0].map((f) => <span key={f} className="absolute right-0 -translate-y-1/2" style={{ top: `${(1 - f) * 100}%` }}>{fmt(top * f)}</span>)}
        </div>
        <div className="min-w-0 flex-1">
          <div tabIndex={0} role="group" aria-label={`Bar chart, ${buckets.length} ${unit}s. Use the left and right arrow keys to read each one.`}
            onKeyDown={move} onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)}
            className="relative h-40 rounded outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50">
            {[0, 50, 100].map((t) => <div key={t} className="absolute inset-x-0 h-px bg-white/[0.07]" style={{ top: `${t}%` }} />)}
            <div className="absolute inset-0 flex">
              {buckets.map((b, i) => (
                <div key={b.start} data-bar={b.views} onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)}
                  className="flex-1 min-w-0 h-full flex items-end justify-center px-px">
                  <div className={cn("w-full max-w-6 rounded-t-[4px] transition-colors", active === i ? "bg-violet-400" : "bg-violet-500")}
                    style={{ height: b.views ? `max(2px, ${(b.views / top) * 100}%)` : 0 }} />
                </div>
              ))}
            </div>
            {cur && active != null && (
              <div role="status" className="absolute z-10 bottom-full mb-1 pointer-events-none px-3 py-2 rounded-lg bg-d1d border border-white/15 shadow-xl whitespace-nowrap"
                style={active < buckets.length / 2 ? { left: `${(active / buckets.length) * 100}%` } : { right: `${(1 - (active + 1) / buckets.length) * 100}%` }}>
                <p className="text-sm font-semibold text-white/95">{cur.views.toLocaleString()} views</p>
                <p className="text-[11px] text-white/50">{cur.label} · {cur.videos} video{cur.videos === 1 ? "" : "s"}</p>
              </div>
            )}
          </div>
          <div className="flex mt-2 h-4 text-[10px] text-white/40" aria-hidden>
            {buckets.map((b, i) => (
              <span key={b.start} className="flex-1 min-w-0 relative">
                {i % every === 0 && <span className={cn("absolute whitespace-nowrap", i === 0 ? "left-0" : i > buckets.length - 3 ? "right-0" : "left-1/2 -translate-x-1/2")}>{format(b.start, unit === "month" ? "MMM yy" : "MMM d")}</span>}
              </span>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/** Which posting times do better than usual. Hidden until there's enough to compare. */
export function PostingTimes({ videos, now }: { videos: Timed[]; now: number }) {
  const [by, setBy] = useState<"hour" | "weekday">("hour");
  const slots = postingTimes(videos, by, now);
  const judged = slots.filter((s) => s.vsUsual != null);
  const best = bestSlot(slots);
  const max = Math.max(1, ...judged.map((s) => s.vsUsual!));

  return (
    <section className={card} aria-label="Posting times">
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-white/85">Best time to post</h2>
        <div className="flex rounded-lg border border-white/[0.08] p-0.5 text-[11px]" role="group" aria-label="Compare by">
          {(["hour", "weekday"] as const).map((k) => (
            <button key={k} type="button" aria-pressed={by === k} onClick={() => setBy(k)}
              className={cn("px-2 py-1 rounded-md font-medium", by === k ? "bg-white/[0.1] text-white/85" : "text-white/45 hover:text-white/70")}>{k === "hour" ? "Time" : "Day"}</button>
          ))}
        </div>
      </div>
      <p className="text-[12px] text-white/50 mt-0.5 mb-4">
        {best ? <><span className="font-semibold text-white/80">{best.label}</span> posts do best so far. 1× is your usual views.</>
          : judged.length >= 2 ? "No time stands out so far. 1× is your usual views."
          : "Needs at least 3 videos, over 48 hours old, at two different times."}
      </p>
      <ul className={by === "hour" ? "space-y-3" : "space-y-1.5"}>
        {slots.map((s) => (
          <li key={s.label} title={`${s.detail ? `${s.detail}, ` : ""}${s.videos} video${s.videos === 1 ? "" : "s"}`} className="flex items-center gap-3 text-[12px]">
            <span className="w-16 flex-shrink-0 text-white/65">{s.label}{s.detail && <span className="block text-[10px] text-white/35 tabular-nums">{s.detail}</span>}</span>
            <span className="flex-1 h-2.5">
              {s.vsUsual != null && <span className="block h-full rounded-r-[4px] bg-violet-500" style={{ width: `${Math.max(1, (s.vsUsual / max) * 100)}%` }} />}
            </span>
            <span className={cn("w-24 text-right tabular-nums", s.vsUsual != null ? "text-white/80 font-semibold" : "text-white/35")}>
              {s.vsUsual != null ? `${s.vsUsual.toFixed(1)}×` : s.videos ? `only ${s.videos} video${s.videos === 1 ? "" : "s"}` : "no videos"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
