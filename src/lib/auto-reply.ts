// Pure auto-reply rule logic — shared by the server responder and the
// "try a comment" tester on the Auto-Respond page, so both always agree.

export const AUTO_REPLY_PLATFORMS = ["youtube", "instagram"] as const;
/** Anti-spam caps per account: platforms flag accounts that reply in bursts. */
export const MAX_REPLIES_PER_RUN = 10;
export const MAX_REPLIES_PER_DAY = 100;
/** Never answer a comment older than this, e.g. after a pause or a lost connection. */
export const MAX_COMMENT_AGE_HOURS = 48;
/** Comments can show up a few minutes after they were written, so each check looks back a little. */
export const CHECK_OVERLAP_MS = 10 * 60_000;
/** Only look at recent posts: old videos rarely get comments and cost API quota. */
export const POST_WINDOW_DAYS = 30;
export const MAX_POSTS_PER_RUN = 25;
export const MAX_TEMPLATE_LENGTH = 500;
/** Separator between reply variations inside the stored template. */
export const VARIANT_SEPARATOR = "\n---\n";

export type RuleLike = {
  id: number;
  triggerKeyword: string | null;
  responseTemplate: string;
};

/** "price, link , collab" → ["price", "link", "collab"]. Empty = match every comment. */
export function parseKeywords(raw: string | null | undefined): string[] {
  return [...new Set((raw ?? "").split(",").map((k) => k.trim().toLowerCase()).filter(Boolean))];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whole-word, case-insensitive match for any keyword ("link" matches "link?"
 * but not "unlinked"). Keywords that aren't word-like (emoji, "$$") fall back
 * to a plain substring match.
 */
export function matchesKeywords(text: string, keywords: string[]): boolean {
  if (keywords.length === 0) return true;
  const t = text.toLowerCase();
  return keywords.some((k) => {
    if (!/[\p{L}\p{N}]/u.test(k)) return t.includes(k);
    return new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRe(k)}($|[^\\p{L}\\p{N}_])`, "u").test(t);
  });
}

/**
 * A rule's stored words: "price, link, -scam" answers comments with "price" or
 * "link", unless they also contain "scam" (see pickRule). No plain words = every comment.
 */
export function ruleWords(raw: string | null | undefined): { include: string[]; exclude: string[] } {
  const all = parseKeywords(raw);
  return {
    include: all.filter((k) => !k.startsWith("-")),
    exclude: all.filter((k) => k.startsWith("-")).map((k) => k.replace(/^-+\s*/, "")).filter(Boolean),
  };
}

/** Keyword rules first (more specific), then catch-alls; ties go to the oldest. */
export function orderRules<R extends RuleLike>(rules: R[]): R[] {
  const rank = (r: R) => (ruleWords(r.triggerKeyword).include.length ? 0 : 1);
  return [...rules].sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

/** Catch-all rules that never get a turn because an older one answers everything. */
export function unusedRules<R extends RuleLike>(activeRulesOfOneAccount: R[]): Set<number> {
  const all = orderRules(activeRulesOfOneAccount);
  const first = all.findIndex((r) => !ruleWords(r.triggerKeyword).include.length);
  return new Set(first < 0 ? [] : all.slice(first + 1).map((r) => r.id));
}

export function splitVariants(template: string): string[] {
  return template.split(/\n-{3,}\n/).map((v) => v.trim()).filter(Boolean);
}

export function joinVariants(variants: string[]): string {
  return variants.map((v) => v.trim()).filter(Boolean).join(VARIANT_SEPARATOR);
}

/** Fill {name} with the commenter's name (handle without "@"). */
export function renderReply(variant: string, ctx: { name?: string | null }): string {
  const name = (ctx.name ?? "").replace(/^@/, "").trim();
  return variant
    .replace(/\{\s*(name|username)\s*\}/gi, name || "there")
    .replace(/[ \t]{2,}/g, " ")   // tidy doubled spaces, keep line breaks
    .trim();
}

/**
 * Pick a variation. Seeded by the comment id so a retried reply is the same
 * text, while different comments get different variations.
 */
export function pickVariant(template: string, seed: string): string {
  const variants = splitVariants(template);
  if (variants.length === 0) return "";
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return variants[Math.abs(h) % variants.length];
}

/**
 * Which rule answers a comment, at most one. The first rule that fits decides:
 * if the comment also has one of its "stay silent" words, nobody answers, so a
 * complaint never falls through to a cheerful thank-you.
 */
export function pickRule<R extends RuleLike>(rules: R[], text: string): R | null {
  const rule = orderRules(rules).find((r) => matchesKeywords(text, ruleWords(r.triggerKeyword).include));
  if (!rule) return null;
  const { exclude } = ruleWords(rule.triggerKeyword);
  return exclude.length && matchesKeywords(text, exclude) ? null : rule;
}

/** SQLite datetime('now') ("YYYY-MM-DD HH:MM:SS", UTC) or ISO → ms. */
export function parseDbTime(s: string | null | undefined): number {
  if (!s) return 0;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}Z` : s;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}
