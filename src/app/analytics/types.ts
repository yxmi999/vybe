import type { PerfResult } from "@/lib/performance";
import type { Campaign } from "./Campaigns";

export type AnalyticsRow = {
  analytics: { id: number; likes: number | null; comments: number | null; shares: number | null; reach: number | null; impressions: number | null; fetchedAt: string | null };
  post: { id: number; content: string; metadata: string | null; platform: string; publishedAt: string | null; platformPostId: string | null; campaignId: number | null };
  account: { username: string };
};

/** A post with everything the page shows about it worked out once. */
export type Video = {
  id: number; platform: string; title: string; username: string; url: string | null;
  at: number; views: number; reach: number; likes: number; comments: number;
  /** null where the platform doesn't share it. */
  shares: number | null;
  engagement: number; rate: number;
  campaignId: number | null; campaign: Campaign | null; revenue: number; toQualify: number | null;
  result?: PerfResult;
};

export function fmt(n: number): string {
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return Math.round(n).toLocaleString();
}
