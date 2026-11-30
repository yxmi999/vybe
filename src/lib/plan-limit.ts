// Client-side handling of "you've hit your plan limit" errors.
//
// Quota-blocked API routes answer 403 with { error, code: "plan_limit" |
// "verify_email", used?, limit? } (see quotaBody in lib/plan.ts). Instead of
// showing that sentence as a raw red error, the app opens <PlanLimitModal />.
// Direct-to-Blob uploads only surface the message text, so detection also
// falls back to matching the known wording.
"use client";

export type PlanLimitCode = "plan_limit" | "verify_email";
export type PlanLimitResource = "clips" | "exports" | "attachments";

export type PlanLimitInfo = {
  code: PlanLimitCode;
  resource: PlanLimitResource;
  used: number | null;
  limit: number | null;
  message: string;
};

export const PLAN_LIMIT_EVENT = "vybe:plan-limit";

const LIMIT_RE = /reached the Free plan limit of (\d+) (clips|exports|post attachments)/i;
const VERIFY_RE = /verify your email to unlock/i;

/** Recognise a plan-limit error from a JSON body, an Error, or a message string. */
export function detectPlanLimit(input: unknown): PlanLimitInfo | null {
  if (input == null) return null;
  let message = "";
  let code: unknown;
  let used: unknown;
  let limit: unknown;
  if (typeof input === "string") message = input;
  else if (input instanceof Error) message = input.message;
  else if (typeof input === "object") {
    const o = input as Record<string, unknown>;
    message = typeof o.error === "string" ? o.error : typeof o.message === "string" ? o.message : "";
    code = o.code; used = o.used; limit = o.limit;
  }

  const m = message.match(LIMIT_RE);
  const resource: PlanLimitResource =
    m?.[2]?.toLowerCase() === "exports" ? "exports"
    : m?.[2]?.toLowerCase().includes("attachment") ? "attachments"
    : "clips";
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

  if (code === "verify_email" || (!code && VERIFY_RE.test(message))) {
    return { code: "verify_email", resource, used: num(used), limit: num(limit), message };
  }
  if (code === "plan_limit" || (!code && m)) {
    const lim = num(limit) ?? (m ? Number(m[1]) : null);
    return { code: "plan_limit", resource, used: num(used) ?? lim, limit: lim, message };
  }
  return null;
}

/** Open the upgrade / verify dialog. */
export function showPlanLimit(info: PlanLimitInfo): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<PlanLimitInfo>(PLAN_LIMIT_EVENT, { detail: info }));
}

/** Open the dialog if `input` is a plan-limit error. Returns whether it was. */
export function handlePlanLimit(input: unknown): boolean {
  const info = detectPlanLimit(input);
  if (info) showPlanLimit(info);
  return !!info;
}

/** True if this message/error is a plan-limit one (for swapping inline errors). */
export function isPlanLimitError(input: unknown): boolean {
  return detectPlanLimit(input) !== null;
}
