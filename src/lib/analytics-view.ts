// Pure calculations behind the Analytics page: time ranges, the views chart,
// posting times, and the CSV export.
import { addDays, addMonths, format, startOfDay, startOfMonth, startOfWeek } from "date-fns";
import { EARLY_HOURS, MIN_BASELINE_VIDEOS } from "./performance";

export const PERIODS = [
  { key: "7", label: "7 days" }, { key: "30", label: "30 days" }, { key: "90", label: "90 days" }, { key: "all", label: "All time" },
] as const;
export type Period = (typeof PERIODS)[number]["key"];

const DAY = 86_400_000;
export type Timed = { platform: string; views: number; at: number };

/** Videos posted within the period, `shift` = 1 for the period just before it. */
export function inPeriod<T extends { at: number }>(videos: T[], period: Period, now: number, shift = 0): T[] {
  if (period === "all") return shift ? [] : videos;
  const len = Number(period) * DAY, end = now - shift * len;
  return videos.filter((v) => v.at > end - len && (shift ? v.at <= end : true));
}

export function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export type ViewsBucket = { start: number; label: string; views: number; videos: number };

/** Views grouped by when the video was posted, with empty days/weeks/months kept. */
export function viewsByDate(videos: Timed[], period: Period, now: number): { unit: "day" | "week" | "month"; buckets: ViewsBucket[] } {
  const dated = videos.filter((v) => v.at > 0);
  if (!dated.length) return { unit: "day", buckets: [] };
  const first = period === "all" ? Math.min(...dated.map((v) => v.at)) : now - (Number(period) - 1) * DAY;
  const span = (now - first) / DAY;
  const unit = span <= 31 ? "day" : span <= 182 ? "week" : "month";
  const floor = (t: number | Date) => unit === "day" ? startOfDay(t) : unit === "week" ? startOfWeek(t, { weekStartsOn: 1 }) : startOfMonth(t);
  const next = (d: Date) => unit === "day" ? addDays(d, 1) : unit === "week" ? addDays(d, 7) : addMonths(d, 1);

  const buckets = new Map<number, ViewsBucket>();
  for (let d = floor(first); d.getTime() <= now; d = next(d)) {
    const label = unit === "month" ? format(d, "MMM yyyy") : unit === "week" ? `Week of ${format(d, "MMM d")}` : format(d, "EEE, MMM d");
    buckets.set(d.getTime(), { start: d.getTime(), label, views: 0, videos: 0 });
  }
  const list = [...buckets.values()];
  for (const v of dated) {
    // A video from the cut-off part of the first day still belongs to the chart.
    const b = buckets.get(floor(v.at).getTime()) ?? list[0];
    b.views += v.views; b.videos++;
  }
  return { unit, buckets: list };
}

/** A round axis top at or above `max`. */
export function niceMax(max: number): number {
  if (max <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 4, 6, 8, 10].map((m) => m * p).find((v) => v >= max)!;
}

export type TimeSlot = { label: string; detail?: string; videos: number; vsUsual: number | null };

const HOURS = [
  { label: "Morning", detail: "6:00–12:00", has: (h: number) => h >= 6 && h < 12 },
  { label: "Afternoon", detail: "12:00–18:00", has: (h: number) => h >= 12 && h < 18 },
  { label: "Evening", detail: "18:00–24:00", has: (h: number) => h >= 18 },
  { label: "Night", detail: "0:00–6:00", has: (h: number) => h < 6 },
];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/**
 * How videos do by posting time, as a multiple of what's usual on their
 * platform, so a big TikTok account doesn't drown out a small YouTube one.
 * Videos still growing are left out, and a slot needs 3 videos to be judged.
 */
export function postingTimes(videos: Timed[], by: "hour" | "weekday", now: number): TimeSlot[] {
  const settled = videos.filter((v) => v.at > 0 && now - v.at >= EARLY_HOURS * 3_600_000);
  const usual = new Map<string, number>();
  for (const p of new Set(settled.map((v) => v.platform))) {
    const views = settled.filter((v) => v.platform === p).map((v) => v.views);
    if (views.length >= MIN_BASELINE_VIDEOS) usual.set(p, median(views));
  }
  const scored = settled.filter((v) => (usual.get(v.platform) ?? 0) > 0).map((v) => ({ d: new Date(v.at), x: v.views / usual.get(v.platform)! }));
  const slot = (label: string, detail: string | undefined, has: (d: Date) => boolean): TimeSlot => {
    const xs = scored.filter((s) => has(s.d)).map((s) => s.x);
    return { label, detail, videos: xs.length, vsUsual: xs.length >= MIN_BASELINE_VIDEOS ? median(xs) : null };
  };
  return by === "hour"
    ? HOURS.map((h) => slot(h.label, h.detail, (d) => h.has(d.getHours())))
    : WEEKDAYS.map((w, i) => slot(w, undefined, (d) => (d.getDay() + 6) % 7 === i));
}

/** The slot worth pointing out: it needs a clear lead over the next best one. */
export function bestSlot(slots: TimeSlot[]): TimeSlot | null {
  const judged = slots.filter((s) => s.vsUsual != null).sort((a, b) => b.vsUsual! - a.vsUsual!);
  return judged.length >= 2 && judged[0].vsUsual! >= judged[1].vsUsual! * 1.25 ? judged[0] : null;
}

export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    if (typeof v === "number") return String(v);
    // Spreadsheets run text that starts like a formula.
    const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\uFEFF" + rows.map((r) => r.map(cell).join(",")).join("\r\n");
}
