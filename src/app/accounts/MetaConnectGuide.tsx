"use client";
import { useEffect } from "react";
import { X, ArrowRight, ChevronDown } from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";

// The one screen before Meta's login. It says only what makes a first attempt
// fail; everything else waits until something actually goes wrong.

const SWITCH_STEPS = [
  "In the Instagram app, open your profile and tap ☰",
  "Tap Account type and tools",
  "Tap Switch to professional account and pick Creator",
];

const PROBLEMS: { match: RegExp; fix: string; showSwitch?: boolean }[] = [
  { match: /no instagram professional account was shared/i, showSwitch: true, fix: "Instagram didn't share an account. Make sure yours is a Creator or Business account, then try again and select it." },
  { match: /business or creator|professional account/i, showSwitch: true, fix: "This is a personal account. Switch it to a Creator account (it's free), then try again." },
  { match: /permissions? error/i, fix: "A permission was switched off. Try again and leave everything on." },
  { match: /expired|session has been invalidated|code has been used|OAuthException/i, fix: "The sign-in took too long. Try again." },
  { match: /not configured|isn't configured/i, fix: "Instagram isn't available right now. Please contact support." },
];

/** What went wrong at Meta, in one sentence. */
export function matchMetaError(detail: string | null) {
  return detail ? PROBLEMS.find((p) => p.match.test(detail)) ?? null : null;
}

export default function MetaConnectGuide({ authUrl, showSwitch, onClose }: {
  authUrl: string;
  /** Open with the "how to switch" steps showing. */
  showSwitch?: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-modal="true" aria-labelledby="ig-connect-title"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="relative w-full max-w-sm max-h-[92vh] overflow-y-auto bg-d12 border border-white/[0.08] rounded-2xl shadow-2xl p-6">
        <button type="button" onClick={onClose} className="absolute top-3 right-3 p-2 text-white/45 hover:text-white/80" aria-label="Close"><X size={16} /></button>

        <BrandIcon platform="instagram" size={28} />
        <h2 id="ig-connect-title" className="mt-4 text-lg font-semibold text-white/90">Connect Instagram</h2>
        <p className="mt-1.5 text-sm text-white/60 leading-relaxed">
          You need a Creator or Business account. When Instagram asks, leave every permission on.
        </p>

        <details open={showSwitch} className="group mt-4 rounded-xl border border-white/[0.08] bg-white/[0.03]">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-3 text-[13px] font-medium text-white/75 hover:text-white [&::-webkit-details-marker]:hidden">
            Have a personal account? Switch for free
            <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" />
          </summary>
          <ol className="list-decimal space-y-1.5 pb-3.5 pl-8 pr-3.5 text-[13px] text-white/60">
            {SWITCH_STEPS.map((s) => <li key={s}>{s}</li>)}
          </ol>
        </details>

        <a href={authUrl} autoFocus className="mt-5 flex w-full items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-violet-500">
          Continue <ArrowRight size={14} />
        </a>
      </div>
    </div>
  );
}
