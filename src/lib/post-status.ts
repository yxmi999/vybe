// How a post's state is named and coloured, shared by the dashboard and calendar.
import { addHours, format, startOfHour } from "date-fns";
import { postLabel } from "./post-title";

const TONE: Record<string, { chip: string; dot: string; label: string }> = {
  scheduled: { chip: "bg-sky-500/20 text-sky-100", dot: "bg-sky-400", label: "Scheduled" },
  publishing: { chip: "bg-violet-500/25 text-violet-100", dot: "bg-violet-400", label: "Going out" },
  published: { chip: "bg-emerald-500/20 text-emerald-100", dot: "bg-emerald-400", label: "Posted" },
  failed: { chip: "bg-rose-500/20 text-rose-100", dot: "bg-rose-400", label: "Failed" },
  draft: { chip: "bg-white/[0.09] text-white/70 border border-dashed border-white/15", dot: "bg-white/40", label: "Draft" },
};
export const tone = (status: string) => TONE[status] ?? TONE.draft;

export const nameOf = (p: { content: string; metadata?: string | null }) => postLabel(p) || "Untitled post";

/** Compose link for a day: noon, or the next hour when noon has passed. */
export function composeHref(day: Date): string {
  const noon = new Date(day); noon.setHours(12, 0, 0, 0);
  const now = new Date();
  const at = noon > now ? noon : startOfHour(addHours(now, 1));
  return `/compose?date=${format(at, "yyyy-MM-dd")}&time=${format(at, "HH:mm")}`;
}
