"use client";
// Text look editor shared by the caption and subtitle panels.
//
// Simple by default, deep on demand:
//   1. Looks — one tap applies a full look (built-ins + the user's saved ones),
//      and "Save" keeps the current settings as a new look.
//   2. The everyday controls — font, style, colour.
//   3. "More options" (remembered per browser) — outline colour/thickness,
//      box colour/opacity, ALL CAPS, reset.
// The font button opens a browser over ~2,000 open-source fonts (Fontsource)
// plus the user's own uploaded fonts. Every option here is also burned into
// the export (lib/clip-filters styleDrawOptions + lib/ass-subtitles).
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check, ChevronDown, Loader2, Plus, Search, Trash2, Type, Upload, X, Bookmark, RotateCcw, Sparkles,
} from "lucide-react";
import { FONT_KEYS, TEXT_FONTS, DEFAULT_TEXT_STYLE, type CustomFont, type TextStyle } from "@/lib/clip-filters";
import { BUILTIN_TEXT_PRESETS, type TextPreset, type TextPresetData } from "@/lib/text-presets";
import type { SubtitleLook } from "@/lib/subtitle-look";
import { DSlider, fontCss, textStyleCss } from "./editor-ui";
import { loadLibraryFont, useUserFonts, type LibraryFont, type UserFont } from "./fonts-client";

const TEMPLATES: { k: TextStyle["template"]; label: string }[] = [
  { k: "outline", label: "Outline" }, { k: "box", label: "Box" }, { k: "shadow", label: "Shadow" }, { k: "pop", label: "Pop" },
];
const SWATCHES = ["FFFFFF", "FFE000", "000000", "FF3B30", "34C759", "32ADE6", "FF2D92", "AF7BFF"];
const ADV_KEY = "vybe.text.advanced";

const btn = (on: boolean) =>
  `border transition-colors ${on
    ? "bg-violet-600/20 border-violet-500/40 text-violet-200"
    : "bg-white/[0.03] border-white/[0.06] text-white/50 hover:text-white/80 hover:border-white/[0.12]"}`;

const fontLabel = (s: TextStyle) => s.customFont?.family ?? TEXT_FONTS[s.font]?.label ?? "Bold";

// ── Saved looks (shared across every editor instance on the page) ──────────
let savedCache: TextPreset[] | null = null;
const savedSubs = new Set<(p: TextPreset[]) => void>();
function setSaved(p: TextPreset[]) { savedCache = p; savedSubs.forEach((s) => s(p)); }
function useSavedPresets(): [TextPreset[], (p: TextPreset[]) => void] {
  const [list, setList] = useState<TextPreset[]>(savedCache ?? []);
  useEffect(() => {
    savedSubs.add(setList);
    if (!savedCache) {
      fetch("/api/text-presets").then((r) => (r.ok ? r.json() : { presets: [] }))
        .then((d: { presets?: TextPreset[] }) => setSaved(d.presets ?? [])).catch(() => {});
    }
    return () => { savedSubs.delete(setList); };
  }, []);
  return [list, setSaved];
}

function ColorRow({ value, onChange, label }: { value: string; onChange: (hex: string) => void; label: string }) {
  const custom = !SWATCHES.includes(value.toUpperCase());
  return (
    <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={label}>
      {SWATCHES.map((c) => (
        <button key={c} type="button" onClick={() => onChange(c)} title={`#${c}`} aria-label={`${label} #${c}`}
          className={`w-6 h-6 rounded-full border transition-transform ${value.toUpperCase() === c ? "ring-2 ring-violet-400 scale-110 border-transparent" : "border-white/20 hover:scale-110"}`}
          style={{ backgroundColor: `#${c}` }} />
      ))}
      {/* Any colour: native picker behind a rainbow swatch. */}
      <label title="Custom colour" className={`relative w-6 h-6 rounded-full cursor-pointer border transition-transform hover:scale-110 ${custom ? "ring-2 ring-violet-400 border-transparent" : "border-white/20"}`}
        style={{ background: custom ? `#${value}` : "conic-gradient(#f43f5e,#f59e0b,#84cc16,#06b6d4,#6366f1,#d946ef,#f43f5e)" }}>
        <input type="color" value={`#${value}`} onChange={(e) => onChange(e.target.value.slice(1).toUpperCase())}
          className="absolute inset-0 opacity-0 cursor-pointer" aria-label={`Custom ${label.toLowerCase()}`} />
      </label>
    </div>
  );
}

function PresetCard({ preset, active, onApply, onDelete }: {
  preset: TextPreset; active: boolean; onApply: () => void; onDelete?: () => void;
}) {
  const s = preset.data.textStyle;
  return (
    <div className="relative group flex-shrink-0 snap-start">
      <button type="button" onClick={onApply} aria-pressed={active} title={preset.name}
        className={`w-[78px] rounded-lg border p-1 text-left transition-colors ${active ? "border-violet-500/60 bg-violet-600/15" : "border-white/[0.06] hover:border-white/[0.15]"}`}>
        <div className="keep-dark h-[42px] rounded-md bg-gradient-to-br from-zinc-700 to-zinc-900 flex items-center justify-center overflow-hidden">
          <span style={{ ...textStyleCss(s, 17), maxWidth: "100%" }} className="whitespace-nowrap">
            Wow<span style={{ color: `#${preset.data.highlight ?? s.color}` }}>!</span>
          </span>
        </div>
        <p className="mt-1 text-[10px] font-medium text-white/65 truncate px-0.5">{preset.name}</p>
      </button>
      {onDelete && (
        <button type="button" onClick={onDelete} aria-label={`Delete ${preset.name}`}
          className="hover-reveal absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-d1a border border-white/15 flex items-center justify-center text-white/50 hover:text-red-400 transition-opacity">
          <X size={10} />
        </button>
      )}
    </div>
  );
}

export function TextStyleEditor({ style, onChange, subtitleLook, onSubtitleLook, highlight, onHighlight, title = "Text style" }: {
  style: TextStyle;
  onChange: (s: TextStyle) => void;
  // Subtitle context: looks also carry the animated-subtitle look + highlight.
  subtitleLook?: SubtitleLook; onSubtitleLook?: (l: SubtitleLook) => void;
  highlight?: string; onHighlight?: (hex: string) => void;
  title?: string;
}) {
  const [saved, setSavedList] = useSavedPresets();
  // Remembered per browser; the editor only renders client-side after a clip loads.
  const [advanced, setAdvanced] = useState(() => {
    try { return typeof window !== "undefined" && localStorage.getItem(ADV_KEY) === "1"; } catch { return false; }
  });
  const [fontsOpen, setFontsOpen] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState("");
  const [savingLook, setSavingLook] = useState(false);

  const toggleAdvanced = () => setAdvanced((v) => {
    try { localStorage.setItem(ADV_KEY, v ? "0" : "1"); } catch { /* storage blocked */ }
    return !v;
  });

  const set = (patch: Partial<TextStyle>) => onChange({ ...style, ...patch });
  const sameStyle = (a: TextStyle, b: TextStyle) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
  const all = [...BUILTIN_TEXT_PRESETS, ...saved];
  const activeId = all.find((p) => sameStyle(p.data.textStyle, style))?.id;

  function apply(p: TextPreset) {
    onChange({ ...p.data.textStyle });
    if (p.data.subtitleLook && onSubtitleLook) onSubtitleLook(p.data.subtitleLook);
    if (p.data.highlight && onHighlight) onHighlight(p.data.highlight);
  }

  async function saveLook() {
    const name = (naming ?? "").trim();
    if (!name) return;
    setSavingLook(true); setSaveErr("");
    const data: TextPresetData = { textStyle: style, ...(subtitleLook ? { subtitleLook } : {}), ...(highlight ? { highlight } : {}) };
    const res = await fetch("/api/text-presets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, data }) });
    const d = await res.json().catch(() => ({}));
    setSavingLook(false);
    if (!res.ok) { setSaveErr(d.error ?? "Couldn't save this look."); return; }
    setSavedList([d as TextPreset, ...saved]);
    setNaming(null);
  }

  async function deleteLook(p: TextPreset) {
    setSavedList(saved.filter((x) => x.id !== p.id));
    await fetch(`/api/text-presets/${p.id}`, { method: "DELETE" }).catch(() => {});
  }

  const boxed = style.template === "box";

  return (
    <div className="space-y-2.5 pt-2 mt-1 border-t border-white/[0.05]">
      <div className="flex items-center justify-between">
        <p className="text-[10px] text-zinc-500 uppercase tracking-wider font-semibold">{title}</p>
        {naming === null ? (
          <button type="button" onClick={() => { setNaming(""); setSaveErr(""); }}
            className="flex items-center gap-1 text-[11px] font-medium text-violet-300 hover:text-violet-200">
            <Bookmark size={11} /> Save look
          </button>
        ) : null}
      </div>

      {naming !== null && (
        <div className="space-y-1">
          <div className="flex gap-1.5">
            <input autoFocus value={naming} onChange={(e) => setNaming(e.target.value)} maxLength={40} placeholder="Name this look"
              onKeyDown={(e) => { if (e.key === "Enter") saveLook(); if (e.key === "Escape") setNaming(null); }}
              className="flex-1 min-w-0 bg-white/[0.04] border border-white/[0.08] rounded-md px-2 py-1.5 text-[12px] text-white/85 outline-none focus:border-violet-500/50 placeholder:text-white/25" />
            <button type="button" onClick={saveLook} disabled={!naming.trim() || savingLook}
              className="px-2.5 rounded-md bg-violet-600 hover:bg-violet-500 text-white text-[11px] font-semibold disabled:opacity-40">
              {savingLook ? <Loader2 size={12} className="animate-spin" /> : "Save"}
            </button>
            <button type="button" onClick={() => setNaming(null)} aria-label="Cancel" className="px-1.5 text-white/35 hover:text-white/70"><X size={13} /></button>
          </div>
          <p className="text-[10px] text-white/30">Saves the font, colours and style{subtitleLook ? ", plus the subtitle animation" : ""} so you can reuse it on any clip.</p>
          {saveErr && <p className="text-[11px] text-red-400">{saveErr}</p>}
        </div>
      )}

      {/* 1 · Looks */}
      <div className="flex gap-1.5 overflow-x-auto pb-1 pt-1.5 -mx-0.5 px-0.5 snap-x">
        {saved.map((p) => (
          <PresetCard key={p.id} preset={p} active={activeId === p.id} onApply={() => apply(p)} onDelete={() => deleteLook(p)} />
        ))}
        {BUILTIN_TEXT_PRESETS.map((p) => (
          <PresetCard key={p.id} preset={p} active={activeId === p.id} onApply={() => apply(p)} />
        ))}
      </div>

      {/* 2 · Everyday controls */}
      <div>
        <button type="button" onClick={() => setFontsOpen(true)}
          className="w-full flex items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-white/[0.03] hover:border-white/[0.15] px-2.5 py-2 transition-colors">
          <span className="flex items-center gap-2 min-w-0">
            <Type size={13} className="text-white/35 flex-shrink-0" />
            <span className="text-[14px] text-white/85 truncate" style={{ fontFamily: textStyleCss(style, 14).fontFamily }}>{fontLabel(style)}</span>
            {style.customFont && <span className="text-[9px] uppercase tracking-wider text-violet-300/80 font-semibold flex-shrink-0">{style.customFont.kind === "lib" ? `Library · ${style.customFont.weight}` : "Uploaded"}</span>}
          </span>
          <span className="flex items-center gap-1 text-[11px] text-violet-300 flex-shrink-0">All fonts <ChevronDown size={12} /></span>
        </button>
        <div className="grid grid-cols-4 gap-1 mt-1.5">
          {FONT_KEYS.map((k) => (
            <button key={k} type="button" onClick={() => onChange({ ...style, font: k, customFont: undefined })}
              style={{ fontFamily: fontCss(k) }} aria-pressed={!style.customFont && style.font === k}
              className={`py-1.5 rounded-md text-[12px] ${btn(!style.customFont && style.font === k)}`}>
              {TEXT_FONTS[k].label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex gap-1" role="radiogroup" aria-label="Text style">
        {TEMPLATES.map(({ k, label }) => (
          <button key={k} type="button" role="radio" aria-checked={style.template === k} onClick={() => set({ template: k })}
            className={`flex-1 py-1.5 rounded-md text-[11px] font-semibold ${btn(style.template === k)}`}>
            {label}
          </button>
        ))}
      </div>

      <ColorRow label="Text colour" value={style.color} onChange={(c) => set({ color: c })} />

      {/* 3 · More options */}
      <button type="button" onClick={toggleAdvanced} aria-expanded={advanced}
        className="w-full flex items-center justify-between py-1 text-[11px] font-semibold text-white/45 hover:text-white/75">
        <span className="flex items-center gap-1.5"><Sparkles size={11} className="text-violet-400" /> More options</span>
        <ChevronDown size={13} className={`transition-transform ${advanced ? "rotate-180" : ""}`} />
      </button>
      {advanced && (
        <div className="space-y-3 rounded-lg border border-white/[0.06] bg-white/[0.015] p-2.5">
          <div className="space-y-1.5">
            <p className="text-[11px] text-white/45">{boxed ? "Outline colour (only if thickness > 0)" : "Outline & shadow colour"}</p>
            <ColorRow label="Outline colour" value={style.outlineColor ?? "000000"} onChange={(c) => set({ outlineColor: c })} />
          </div>
          <DSlider label="Outline thickness" value={style.strokeWidth ?? (boxed || style.template === "shadow" ? 0 : 1)} min={0} max={3} step={0.1}
            resetTo={boxed || style.template === "shadow" ? 0 : 1}
            onChange={(v) => set({ strokeWidth: v })} format={(v) => (v === 0 ? "None" : `${v.toFixed(1)}×`)} />
          {boxed && (
            <>
              <div className="space-y-1.5">
                <p className="text-[11px] text-white/45">Box colour</p>
                <ColorRow label="Box colour" value={style.boxColor ?? "000000"} onChange={(c) => set({ boxColor: c })} />
              </div>
              <DSlider label="Box opacity" value={style.boxOpacity ?? 62} min={10} max={100} step={1} resetTo={62}
                onChange={(v) => set({ boxOpacity: Math.round(v) })} format={(v) => `${Math.round(v)}%`} />
            </>
          )}
          <button type="button" role="switch" aria-checked={!!style.uppercase} onClick={() => set({ uppercase: !style.uppercase || undefined })}
            className="w-full flex items-center justify-between rounded-md px-2 py-1.5 hover:bg-white/[0.03]">
            <span className="text-[12px] text-white/70">ALL CAPS</span>
            <span className={`relative w-8 h-[18px] rounded-full transition-colors ${style.uppercase ? "bg-violet-600" : "bg-white/15"}`}>
              <span className={`absolute top-0.5 w-3.5 h-3.5 rounded-full bg-white transition-all ${style.uppercase ? "left-[16px]" : "left-0.5"}`} />
            </span>
          </button>
          <button type="button" onClick={() => onChange({ ...DEFAULT_TEXT_STYLE })}
            className="flex items-center gap-1.5 text-[11px] text-white/35 hover:text-white/70">
            <RotateCcw size={11} /> Reset text style
          </button>
        </div>
      )}

      {fontsOpen && (
        <FontBrowser current={style.customFont} onClose={() => setFontsOpen(false)}
          onPick={(cf) => { onChange({ ...style, customFont: cf }); setFontsOpen(false); }}
          onPickBundled={(k) => { onChange({ ...style, font: k, customFont: undefined }); setFontsOpen(false); }}
          bundled={!style.customFont ? style.font : null} />
      )}
    </div>
  );
}

// Equal-looking styles compare equal (absent optional field = its default).
function normalize(s: TextStyle) {
  return {
    font: s.font, color: s.color.toUpperCase(), template: s.template,
    cf: s.customFont ? `${s.customFont.kind}:${s.customFont.id}:${"weight" in s.customFont ? s.customFont.weight : ""}` : "",
    oc: (s.outlineColor ?? "000000").toUpperCase(), sw: s.strokeWidth ?? null,
    bc: (s.boxColor ?? "000000").toUpperCase(), bo: s.boxOpacity ?? 62, up: !!s.uppercase,
  };
}

// ── Font browser ───────────────────────────────────────────────────────────
const CATS: { k: string; label: string }[] = [
  { k: "", label: "All" }, { k: "sans-serif", label: "Sans" }, { k: "display", label: "Display" },
  { k: "handwriting", label: "Handwriting" }, { k: "serif", label: "Serif" }, { k: "monospace", label: "Mono" },
];
// Captions read best heavy: default to the boldest weight up to 800.
const pickWeight = (ws: number[]) => [...ws].filter((w) => w <= 800).sort((a, b) => b - a)[0] ?? ws[0] ?? 400;

function FontBrowser({ current, bundled, onPick, onPickBundled, onClose }: {
  current?: CustomFont; bundled: TextStyle["font"] | null;
  onPick: (cf: CustomFont) => void; onPickBundled: (k: TextStyle["font"]) => void; onClose: () => void;
}) {
  const [tab, setTab] = useState<"library" | "mine">(current?.kind === "user" ? "mine" : "library");
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const [fonts, setFonts] = useState<LibraryFont[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<string | null>(current?.kind === "lib" ? current.id : null);
  const [userFonts, setUserFonts] = useUserFonts();
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      setLoading(true);
      fetch(`/api/fonts/library?q=${encodeURIComponent(q)}&category=${cat}&limit=90`)
        .then(async (r) => ({ ok: r.ok, d: await r.json().catch(() => ({})) }))
        .then(({ ok, d }) => {
          if (!alive) return;
          if (!ok) { setError(d.error ?? "Couldn't load fonts."); setFonts([]); }
          else { setError(""); setFonts(d.fonts ?? []); setTotal(d.total ?? 0); }
        })
        .catch(() => alive && setError("Couldn't load fonts."))
        .finally(() => alive && setLoading(false));
    }, q ? 250 : 0);
    return () => { alive = false; clearTimeout(t); };
  }, [q, cat]);

  async function upload(file: File) {
    setUploadErr(""); setUploading(true);
    try {
      const res = await fetch(`/api/fonts?name=${encodeURIComponent(file.name)}`, { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error ?? "Upload failed");
      const f = d as UserFont;
      setUserFonts([f, ...userFonts]);
      onPick({ kind: "user", id: f.id, family: f.label });
    } catch (err) {
      setUploadErr(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  async function removeFont(f: UserFont) {
    setUserFonts(userFonts.filter((x) => x.id !== f.id));
    await fetch(`/api/fonts/${f.id}`, { method: "DELETE" }).catch(() => {});
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Choose a font" onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-xl max-h-[88vh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-white/[0.08] bg-d12 shadow-2xl">
        <div className="flex items-center justify-between px-4 pt-4 pb-3">
          <div>
            <h3 className="text-[15px] font-semibold text-white/90">Fonts</h3>
            <p className="text-[11px] text-white/35">Free for commercial use. Exports use the exact same file.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg text-white/40 hover:text-white/80 hover:bg-white/[0.05]"><X size={16} /></button>
        </div>

        <div className="px-4 flex gap-1 border-b border-white/[0.06]" role="tablist">
          {([["library", `Library${total ? ` · ${total.toLocaleString()}` : ""}`], ["mine", `My fonts${userFonts.length ? ` · ${userFonts.length}` : ""}`]] as const).map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
              className={`px-3 py-2 text-[12px] font-semibold border-b-2 -mb-px transition-colors ${tab === k ? "border-violet-500 text-white/90" : "border-transparent text-white/40 hover:text-white/70"}`}>
              {l}
            </button>
          ))}
        </div>

        {tab === "library" ? (
          <>
            <div className="px-4 pt-3 space-y-2">
              <div className="relative">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/30" />
                <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search fonts, e.g. Bangers, Roboto…"
                  className="w-full bg-white/[0.04] border border-white/[0.08] rounded-lg pl-8 pr-3 py-2 text-[13px] text-white/85 outline-none focus:border-violet-500/50 placeholder:text-white/25" />
              </div>
              <div className="flex gap-1 overflow-x-auto pb-1">
                {CATS.map((c) => (
                  <button key={c.k} type="button" onClick={() => setCat(c.k)} aria-pressed={cat === c.k}
                    className={`flex-shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium ${btn(cat === c.k)}`}>{c.label}</button>
                ))}
              </div>
            </div>
            <div className="flex-1 overflow-y-auto px-4 pb-4 pt-2 min-h-[240px]">
              {!q && !cat && (
                <div className="mb-3">
                  <p className="text-[10px] uppercase tracking-wider text-white/30 font-semibold mb-1.5">Built in</p>
                  <div className="grid grid-cols-4 gap-1">
                    {FONT_KEYS.map((k) => (
                      <button key={k} type="button" onClick={() => onPickBundled(k)} style={{ fontFamily: fontCss(k) }}
                        className={`py-2 rounded-md text-[13px] ${btn(bundled === k)}`}>{TEXT_FONTS[k].label}</button>
                    ))}
                  </div>
                  <p className="text-[10px] uppercase tracking-wider text-white/30 font-semibold mt-3">Popular for captions</p>
                </div>
              )}
              {error ? <p className="text-[12px] text-amber-300/80 py-6 text-center">{error}</p>
                : loading && fonts.length === 0 ? <div className="py-10 flex justify-center"><Loader2 size={18} className="animate-spin text-white/30" /></div>
                : fonts.length === 0 ? <p className="text-[12px] text-white/35 py-6 text-center">No fonts match “{q}”.</p>
                : (
                  <div className="grid sm:grid-cols-2 gap-1.5">
                    {fonts.map((f) => (
                      <LibraryFontCard key={f.id} font={f} current={current} expanded={expanded === f.id}
                        onExpand={() => setExpanded(expanded === f.id ? null : f.id)}
                        onPick={(w) => onPick({ kind: "lib", id: f.id, weight: w, family: f.family })} />
                    ))}
                  </div>
                )}
              <p className="mt-3 text-[10px] text-white/25 text-center">Fonts by Google Fonts &amp; Fontsource, open licences.</p>
            </div>
          </>
        ) : (
          <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2 min-h-[240px]">
            <input ref={fileRef} type="file" accept=".ttf,.otf,font/ttf,font/otf" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
              className="w-full flex items-center justify-center gap-2 rounded-xl border border-dashed border-violet-500/35 py-4 text-[13px] font-medium text-violet-200 hover:bg-violet-500/[0.06] disabled:opacity-50">
              {uploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
              {uploading ? "Uploading…" : "Upload a font (.ttf or .otf, up to 4 MB)"}
            </button>
            {uploadErr && <p className="text-[11px] text-red-400">{uploadErr}</p>}
            <p className="text-[10px] text-white/30">Only upload fonts you have the rights to use in videos.</p>
            {userFonts.map((f) => {
              const on = current?.kind === "user" && current.id === f.id;
              return (
                <div key={f.id} className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 ${on ? "border-violet-500/50 bg-violet-600/10" : "border-white/[0.06]"}`}>
                  <button type="button" onClick={() => onPick({ kind: "user", id: f.id, family: f.label })} className="flex-1 min-w-0 text-left">
                    <span className="block text-[18px] text-white/85 truncate" style={{ fontFamily: `'VybeUser-${f.id}', sans-serif` }}>{f.label}</span>
                    <span className="block text-[10px] text-white/30 uppercase">{f.format}</span>
                  </button>
                  {on && <Check size={14} className="text-violet-300" />}
                  <button type="button" onClick={() => removeFont(f)} aria-label={`Delete ${f.label}`} className="p-1.5 text-white/30 hover:text-red-400"><Trash2 size={13} /></button>
                </div>
              );
            })}
            {userFonts.length === 0 && !uploading && (
              <p className="text-[12px] text-white/35 text-center py-4 flex items-center justify-center gap-1.5"><Plus size={12} /> Your uploaded fonts show up here.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function LibraryFontCard({ font, current, expanded, onExpand, onPick }: {
  font: LibraryFont; current?: CustomFont; expanded: boolean; onExpand: () => void; onPick: (weight: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const weight = useMemo(() => pickWeight(font.weights), [font.weights]);
  const isCurrent = current?.kind === "lib" && current.id === font.id;

  // Only download a font's preview once its card scrolls into view.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setVisible(true); io.disconnect(); } }, { rootMargin: "120px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => { if (visible) loadLibraryFont(font.id, weight); }, [visible, font.id, weight]);
  useEffect(() => { if (expanded) font.weights.forEach((w) => loadLibraryFont(font.id, w)); }, [expanded, font.id, font.weights]);

  return (
    <div ref={ref} className={`rounded-lg border transition-colors ${isCurrent ? "border-violet-500/50 bg-violet-600/10" : "border-white/[0.06] hover:border-white/[0.14]"}`}>
      <div className="flex items-center">
        <button type="button" onClick={() => onPick(isCurrent ? current.weight : weight)} className="flex-1 min-w-0 text-left px-3 py-2">
          <span className="block text-[19px] leading-tight text-white/90 truncate"
            style={{ fontFamily: visible ? `'VybeLib-${font.id}-${weight}', sans-serif` : "inherit" }}>{font.family}</span>
          <span className="block text-[10px] text-white/30 capitalize">{font.category.replace("-", " ")}{font.weights.length > 1 ? ` · ${font.weights.length} weights` : ""}</span>
        </button>
        {font.weights.length > 1 && (
          <button type="button" onClick={onExpand} aria-expanded={expanded} aria-label={`${font.family} weights`}
            className="px-2 self-stretch text-white/30 hover:text-white/70"><ChevronDown size={13} className={expanded ? "rotate-180" : ""} /></button>
        )}
      </div>
      {expanded && (
        <div className="flex flex-wrap gap-1 px-2 pb-2">
          {font.weights.map((w) => {
            const on = isCurrent && current.weight === w;
            return (
              <button key={w} type="button" onClick={() => onPick(w)}
                className={`px-2 py-1 rounded text-[12px] ${btn(on)}`} style={{ fontFamily: `'VybeLib-${font.id}-${w}', sans-serif` }}>
                {w}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
