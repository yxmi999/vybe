"use client";

import { useState } from "react";
import { X, Plus, Info } from "lucide-react";

export const MAX_KEYWORDS = 16;

// One-tap keyword packs for common kinds of streams. Words are matched loosely
// (caps, stretched letters, plurals, emote variants, "100x" = any ≥100×).
export const KEYWORD_PACKS: { id: string; emoji: string; label: string; words: string[] }[] = [
  { id: "wins", emoji: "🎰", label: "Big wins", words: ["big win", "max win", "mega win", "huge win", "jackpot", "100x", "bonus", "scatter", "oh my god", "omg", "lets go", "epic"] },
  { id: "hype", emoji: "👏", label: "Hype emotes", words: ["clap", "pog", "lets go", "gigachad", "W", "catjam", "🔥"] },
  { id: "funny", emoji: "😂", label: "Funny", words: ["lmao", "kekw", "icant", "omegalul", "dead", "💀", "😂"] },
  { id: "clutch", emoji: "🎯", label: "Clutch plays", words: ["clutch", "insane", "no way", "ace", "goat", "cracked"] },
  { id: "rage", emoji: "😡", label: "Rage", words: ["rage", "tilted", "rigged", "unlucky", "mad", "why"] },
  { id: "scary", emoji: "😱", label: "Scares", words: ["jumpscare", "scared", "ahh", "nope", "scream"] },
];

const norm = (s: string) => s.trim().toLowerCase();

/** Chip input + keyword packs. `value` is the keyword list (original spelling). */
export default function KeywordPicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const [tips, setTips] = useState(false);
  const has = (w: string) => value.some((k) => norm(k) === norm(w));
  const full = value.length >= MAX_KEYWORDS;

  function add(words: string[]) {
    const next = [...value];
    for (const w of words.map((x) => x.trim()).filter(Boolean)) {
      if (next.length >= MAX_KEYWORDS) break;
      if (!next.some((k) => norm(k) === norm(w))) next.push(w.slice(0, 40));
    }
    onChange(next);
  }
  function commitDraft() {
    if (!draft.trim()) return;
    add(draft.split(","));
    setDraft("");
  }
  const packOn = (p: (typeof KEYWORD_PACKS)[number]) => p.words.every(has);
  function togglePack(p: (typeof KEYWORD_PACKS)[number]) {
    if (packOn(p)) onChange(value.filter((k) => !p.words.some((w) => norm(w) === norm(k))));
    else add(p.words);
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] uppercase tracking-wider text-white/35 font-semibold">
          Look for <span className="normal-case tracking-normal font-normal text-white/25">· optional — moments where chat or the streamer says these</span>
        </p>
        <button type="button" onClick={() => setTips((t) => !t)} aria-expanded={tips}
          className="flex items-center gap-1 text-[11px] text-white/35 hover:text-white/70 transition-colors flex-shrink-0">
          <Info size={12} /> How it matches
        </button>
      </div>

      {/* Packs */}
      <div className="flex flex-wrap gap-1.5">
        {KEYWORD_PACKS.map((p) => {
          const on = packOn(p);
          return (
            <button key={p.id} type="button" onClick={() => togglePack(p)} aria-pressed={on}
              title={p.words.join(", ")}
              className={`flex items-center gap-1.5 h-8 px-2.5 rounded-full border text-[12px] font-medium transition-colors ${
                on ? "bg-violet-600/20 border-violet-500/40 text-violet-100"
                  : "bg-white/[0.02] border-white/[0.08] text-white/55 hover:text-white/85 hover:border-white/[0.16]"
              }`}>
              <span aria-hidden>{p.emoji}</span> {p.label}
            </button>
          );
        })}
      </div>

      {/* Chips + input */}
      <div
        className="flex flex-wrap items-center gap-1.5 min-h-10 bg-black/30 border border-white/[0.08] rounded-lg px-2 py-1.5 focus-within:border-violet-500/40 transition-colors"
        onClick={(e) => (e.currentTarget.querySelector("input") as HTMLInputElement | null)?.focus()}
      >
        {value.map((k) => (
          <span key={k} className="flex items-center gap-1 h-6 pl-2 pr-1 rounded-md bg-violet-500/15 border border-violet-500/25 text-[12px] text-violet-100">
            {k}
            <button type="button" aria-label={`Remove ${k}`} onClick={() => onChange(value.filter((x) => x !== k))}
              className="p-0.5 rounded text-violet-200/60 hover:text-white hover:bg-white/10">
              <X size={11} />
            </button>
          </span>
        ))}
        <input
          value={draft}
          disabled={full}
          onChange={(e) => {
            const v = e.target.value;
            if (v.includes(",")) { add(v.split(",")); setDraft(""); } else setDraft(v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commitDraft(); }
            else if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={commitDraft}
          placeholder={full ? `Max ${MAX_KEYWORDS} keywords` : value.length ? "Add another…" : "Type a word or phrase, press Enter — e.g. big win, 1000x, clap"}
          aria-label="Add a keyword"
          className="flex-1 min-w-[140px] h-6 bg-transparent text-[12px] text-white/85 placeholder:text-white/25 outline-none disabled:cursor-not-allowed"
        />
        {draft.trim() && (
          <button type="button" onClick={commitDraft} className="flex items-center gap-1 h-6 px-2 rounded-md text-[11px] text-white/60 hover:text-white bg-white/[0.06]">
            <Plus size={11} /> Add
          </button>
        )}
        {value.length > 0 && (
          <button type="button" onClick={() => onChange([])} className="ml-auto h-6 px-2 rounded-md text-[11px] text-white/35 hover:text-white/75">
            Clear
          </button>
        )}
      </div>

      {tips && (
        <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-1 text-[11px] text-white/45 leading-relaxed rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
          <li><span className="text-white/75">Loose on purpose:</span> “big win” also catches BIGGG WINNN, #bigwin, biggest win.</li>
          <li><span className="text-white/75">Multipliers:</span> “100x” catches any 100× or bigger — x250, 1,000x, 2.5kx.</li>
          <li><span className="text-white/75">Emotes:</span> type the emote name — “clap” catches Clap, EZ Clap, peepoClap.</li>
          <li><span className="text-white/75">Voice spikes win:</span> we listen to each moment — a keyword the streamer <em>screams</em> 📣 ranks above one said calmly 🎙, which ranks above chat only 💬.</li>
          <li><span className="text-white/75">Short words</span> (“W”, “GG”) match whole words only.</li>
          <li><span className="text-white/75">Use chat words:</span> what viewers spam works better than descriptions (“jackpot”, not “a big moment”).</li>
        </ul>
      )}
    </div>
  );
}
