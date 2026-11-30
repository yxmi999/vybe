"use client";
// App-wide dialog for "you've hit your Free plan limit" (and "verify your email
// first"). Opens on the PLAN_LIMIT_EVENT, and also watches every /api/ 403
// response for a { code: "plan_limit" | "verify_email" } body, so any page
// that hits the quota gets the same upgrade path without extra wiring.
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, Loader2, Mail, Sparkles, X, Zap } from "lucide-react";
import { detectPlanLimit, PLAN_LIMIT_EVENT, type PlanLimitInfo } from "@/lib/plan-limit";
import { PLAN_PRICING } from "@/lib/pricing";

const NOUN: Record<PlanLimitInfo["resource"], string> = {
  clips: "clips",
  exports: "exports",
  attachments: "post attachments",
};

const PERKS = ["Unlimited clips & exports", "1080p, no watermark", "Clips kept forever", "Auto-Pilot scheduling"];

function resetLabel(): string {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const days = Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 86_400_000));
  const date = next.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `Resets ${date} · in ${days} day${days === 1 ? "" : "s"}`;
}

export default function PlanLimitModal() {
  const [info, setInfo] = useState<PlanLimitInfo | null>(null);
  const [resend, setResend] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const primaryRef = useRef<HTMLAnchorElement & HTMLButtonElement>(null);

  const open = useCallback((next: PlanLimitInfo) => {
    // Several requests can fail at once — keep the first dialog, don't flicker.
    setInfo((cur) => cur ?? next);
    setResend("idle");
  }, []);
  const close = useCallback(() => setInfo(null), []);

  // Explicit triggers (showPlanLimit / handlePlanLimit).
  useEffect(() => {
    const onEvent = (e: Event) => open((e as CustomEvent<PlanLimitInfo>).detail);
    window.addEventListener(PLAN_LIMIT_EVENT, onEvent);
    return () => window.removeEventListener(PLAN_LIMIT_EVENT, onEvent);
  }, [open]);

  // Catch-all: inspect 403s from our own API without consuming the body.
  useEffect(() => {
    const original = window.fetch;
    const patched: typeof window.fetch = async (input, init) => {
      const res = await original(input, init);
      try {
        if (res.status === 403 && (res.headers.get("content-type") ?? "").includes("application/json")) {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (new URL(url, window.location.href).origin === window.location.origin) {
            res.clone().json().then((body) => {
              const hit = detectPlanLimit(body);
              if (hit) open(hit);
            }).catch(() => {});
          }
        }
      } catch { /* never break the caller's fetch */ }
      return res;
    };
    window.fetch = patched;
    return () => { if (window.fetch === patched) window.fetch = original; };
  }, [open]);

  // Escape to close, lock page scroll, focus the main action.
  useEffect(() => {
    if (!info) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const t = setTimeout(() => primaryRef.current?.focus(), 30);
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; clearTimeout(t); };
  }, [info, close]);

  async function resendEmail() {
    setResend("sending");
    try {
      const r = await fetch("/api/auth/verify-email/send", { method: "POST" });
      const d = (await r.json().catch(() => ({}))) as { alreadyVerified?: boolean };
      if (d.alreadyVerified) { close(); window.location.reload(); return; }
      setResend(r.ok ? "sent" : "error");
    } catch {
      setResend("error");
    }
  }

  if (!info) return null;
  const verify = info.code === "verify_email";
  const noun = NOUN[info.resource];
  const limit = info.limit;
  const used = Math.min(info.used ?? limit ?? 0, limit ?? Infinity);
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 100;

  return (
    <div className="fixed inset-0 z-[200] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/70 backdrop-blur-sm"
      onClick={close}>
      <div role="dialog" aria-modal="true" aria-labelledby="plan-limit-title" aria-describedby="plan-limit-desc"
        onClick={(e) => e.stopPropagation()}
        className="relative w-full sm:max-w-[420px] rounded-t-2xl sm:rounded-2xl border border-white/[0.09] bg-d11 shadow-2xl overflow-hidden">

        {/* Glow header */}
        <div className="relative px-6 pt-7 pb-5 text-center">
          <div className="pointer-events-none absolute inset-x-0 -top-24 h-48 bg-[radial-gradient(ellipse_at_center,rgba(124,58,237,0.28),transparent_70%)]" />
          <button type="button" onClick={close} aria-label="Close"
            className="absolute right-3 top-3 w-8 h-8 flex items-center justify-center rounded-lg text-white/40 hover:text-white hover:bg-white/[0.06] transition-colors">
            <X size={16} />
          </button>
          <div className={`relative mx-auto mb-4 w-12 h-12 rounded-2xl flex items-center justify-center border ${verify
            ? "bg-amber-500/15 border-amber-400/30 text-amber-300"
            : "bg-violet-500/15 border-violet-400/30 text-violet-300"}`}>
            {verify ? <Mail size={22} /> : <Sparkles size={22} />}
          </div>
          <h2 id="plan-limit-title" className="relative text-[18px] font-semibold text-white leading-snug">
            {verify ? "Verify your email to start clipping" : `You've used all your free ${noun}`}
          </h2>
          <p id="plan-limit-desc" className="relative mt-1.5 text-[13px] text-white/55 leading-relaxed">
            {verify
              ? "Your 10 free clips a month unlock as soon as you confirm your address. Check your inbox (and spam) for the link."
              : `The Free plan includes ${limit ?? "a limited number of"} ${noun} a month. Upgrade to keep going right now, or wait for your monthly reset.`}
          </p>
        </div>

        {!verify && (
          <div className="px-6">
            {/* Usage meter */}
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.03] px-4 py-3">
              <div className="flex items-baseline justify-between text-[12px]">
                <span className="font-medium text-white/80">
                  {limit != null ? `${used} / ${limit} ${noun}` : `Monthly ${noun}`}
                </span>
                <span className="text-white/40">{resetLabel()}</span>
              </div>
              <div className="mt-2 h-1.5 rounded-full bg-white/[0.07] overflow-hidden" role="progressbar"
                aria-valuemin={0} aria-valuemax={limit ?? 100} aria-valuenow={limit != null ? used : 100}>
                <div className="h-full rounded-full bg-gradient-to-r from-violet-500 to-fuchsia-500" style={{ width: `${pct}%` }} />
              </div>
            </div>

            {/* What Creator unlocks */}
            <ul className="mt-4 grid grid-cols-2 gap-x-3 gap-y-2">
              {PERKS.map((p) => (
                <li key={p} className="flex items-start gap-1.5 text-[12px] text-white/70">
                  <Check size={13} className="mt-[2px] flex-shrink-0 text-emerald-400" />
                  {p}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Actions */}
        <div className="px-6 pt-5 pb-6 flex flex-col gap-2">
          {verify ? (
            <button ref={primaryRef} type="button" onClick={resendEmail} disabled={resend === "sending" || resend === "sent"}
              className="h-11 rounded-xl font-semibold text-[14px] text-white flex items-center justify-center gap-2
                bg-gradient-to-b from-violet-500 to-violet-700 border border-violet-400/40 hover:from-violet-400 hover:to-violet-600
                disabled:opacity-60 transition-all">
              {resend === "sending" && <Loader2 size={15} className="animate-spin" />}
              {resend === "sent" ? "Email sent. Check your inbox" : resend === "sending" ? "Sending…" : "Resend verification email"}
            </button>
          ) : (
            <Link ref={primaryRef} href="/billing" onClick={close}
              className="h-11 rounded-xl font-semibold text-[14px] text-white flex items-center justify-center gap-2
                bg-gradient-to-b from-violet-500 to-violet-700 border border-violet-400/40 shadow-[0_0_20px_rgba(124,58,237,0.35)]
                hover:from-violet-400 hover:to-violet-600 transition-all">
              <Zap size={15} className="fill-white" />
              Upgrade to Creator · ${PLAN_PRICING.creator.monthly}/mo
            </Link>
          )}
          {resend === "error" && <p className="text-center text-[12px] text-red-400">Couldn&apos;t send the email. Try again in a minute.</p>}
          <button type="button" onClick={close}
            className="h-10 rounded-xl text-[13px] font-medium text-white/55 hover:text-white hover:bg-white/[0.05] transition-colors">
            {verify ? "Close" : "Maybe later"}
          </button>
          {!verify && (
            <Link href="/billing" onClick={close} className="text-center text-[12px] text-white/35 hover:text-white/60 transition-colors">
              Compare all plans
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
