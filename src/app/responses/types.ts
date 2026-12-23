import { formatDistanceToNow } from "date-fns";
import { AUTO_REPLY_PLATFORMS, parseDbTime } from "@/lib/auto-reply";

export type Account = { id: number; platform: string; username: string; needsReconnect?: boolean };
export type Rule = {
  id: number; accountId: number; triggerKeyword: string | null; responseTemplate: string; isActive: boolean;
  lastCheckedAt: string | null; repliesSent: number | null; lastReplyAt: string | null; lastError: string | null; createdAt: string | null;
  account: { username: string; platform: string; isActive?: boolean };
};
export type Reply = {
  id: number; ruleId: number | null; commentId: string; commentAuthor: string | null; commentText: string | null; replyText: string | null;
  status: "pending" | "sent" | "failed"; error: string | null; createdAt: string | null;
  platform: string; username: string; postTitle: string | null; platformPostId: string | null;
};

export const at = (username: string) => `@${username.replace(/^@/, "")}`;
export const supported = (platform: string) => (AUTO_REPLY_PLATFORMS as readonly string[]).includes(platform);
export const ago = (s: string | null | undefined) => {
  const t = parseDbTime(s);
  return t ? formatDistanceToNow(t, { addSuffix: true }) : "never";
};
export const inputCls = "w-full bg-white/[0.04] border border-white/[0.09] rounded-lg px-3 py-2 text-sm text-white/85 outline-none focus:border-violet-500/60 focus:ring-2 focus:ring-violet-500/15 transition-all placeholder:text-white/30";
