"use client";
// A selectable connected-account tile for mass posting (Compose + Auto-Pilot):
// brand mark, @handle, what the video becomes there, and an optional slot
// (timing control) shown while selected.
import { Check } from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import { PLATFORM_FORMAT, PLATFORM_LABEL } from "@/lib/post-targets";
import { cn } from "@/lib/utils";

const RING: Record<string, string> = {
  youtube: "from-red-500/25 to-red-500/5",
  instagram: "from-pink-500/25 via-fuchsia-500/10 to-amber-400/5",
  tiktok: "from-cyan-400/20 to-rose-500/10",
  twitter: "from-white/15 to-white/[0.03]",
};

export default function AccountTile({
  platform, username, selected, onToggle, format, note, disabled, children,
}: {
  platform: string;
  username: string;
  selected: boolean;
  onToggle: () => void;
  /** Override the default "Short / Reel / …" label. */
  format?: string;
  /** Small warning/info line under the handle. */
  note?: string;
  disabled?: boolean;
  /** Extra controls shown under the tile while selected (e.g. timing). */
  children?: React.ReactNode;
}) {
  return (
    <div className={cn(
      "rounded-xl border transition-colors",
      selected ? "border-violet-500/45 bg-violet-600/[0.07]" : "border-white/[0.07] bg-white/[0.02] hover:border-white/[0.14]",
      disabled && "opacity-50",
    )}>
      <button type="button" onClick={onToggle} disabled={disabled} aria-pressed={selected}
        className="w-full flex items-center gap-3 p-2.5 text-left disabled:cursor-not-allowed">
        <span className={cn("relative flex items-center justify-center w-9 h-9 rounded-lg bg-gradient-to-br border border-white/[0.06] flex-shrink-0", RING[platform] ?? "from-white/10 to-transparent")}>
          <BrandIcon platform={platform} size={17} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-white/85 truncate">@{username.replace(/^@/, "")}</span>
          <span className="block text-[11px] text-white/35 truncate">
            {PLATFORM_LABEL[platform] ?? platform} · {format ?? PLATFORM_FORMAT[platform] ?? "Post"}
          </span>
        </span>
        <span className={cn(
          "flex items-center justify-center w-5 h-5 rounded-md border flex-shrink-0 transition-colors",
          selected ? "bg-violet-600 border-violet-500 text-white" : "border-white/15 text-transparent",
        )}>
          <Check size={12} strokeWidth={3} />
        </span>
      </button>
      {selected && (note || children) && (
        <div className="px-2.5 pb-2.5 -mt-0.5 space-y-2">
          {children}
          {note && <p className="text-[10.5px] leading-snug text-amber-200/70">{note}</p>}
        </div>
      )}
    </div>
  );
}
