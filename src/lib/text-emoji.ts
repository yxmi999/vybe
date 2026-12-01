// Burn text that contains emoji (server-only).
//
// ffmpeg's drawtext can't draw colour emoji — they came out as empty boxes or
// nothing at all, while the editor preview showed them. So a caption / card
// with emoji is laid out here instead: text runs are still drawn by drawtext
// (same fonts and styling as everywhere else), and each emoji is a Twemoji
// PNG overlaid in the gap between runs. Run widths come from the font's own
// metrics (lib/font-metrics), measured the way drawtext lays text out.
//
// The result is a list of filters that, like splitFilterGraph, each take one
// unlabeled input and give one unlabeled output — overlays read their image
// through a `movie=` source, so no extra -i inputs are needed and the filters
// drop into any existing comma-joined chain (-vf or -filter_complex).
import { existsSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import {
  type TextStyle, captionGeometry, escapeDrawtext, filterPath, fontfileOpt, styleCase, styleDrawOptions,
} from "./clip-filters";
import { fontMetrics } from "./font-metrics";

const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;
export const hasEmoji = (text: string) => EMOJI_RE.test(text);

// Twemoji (CC-BY 4.0) via jsDelivr, cached on disk across renders.
const TWEMOJI = "https://cdn.jsdelivr.net/gh/jdecked/twemoji@15.1.0/assets/72x72";
const CACHE_DIR = path.join(os.tmpdir(), "vybe-emoji");
const missing = new Set<string>();

// Twemoji file name: code points in hex joined by "-"; the U+FE0F variation
// selector is dropped unless the sequence contains a zero-width joiner.
function twemojiName(g: string): string {
  const s = g.includes("‍") ? g : g.replace(/️/g, "");
  return [...s].map((c) => c.codePointAt(0)!.toString(16)).join("-");
}

async function emojiPng(g: string): Promise<string | null> {
  const names = [...new Set([twemojiName(g), [...g].map((c) => c.codePointAt(0)!.toString(16)).join("-")])];
  for (const name of names) {
    if (!/^[0-9a-f-]{2,80}$/.test(name) || missing.has(name)) continue;
    const file = path.join(CACHE_DIR, `${name}.png`);
    if (existsSync(file)) return file;
    try {
      const res = await fetch(`${TWEMOJI}/${name}.png`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) { if (res.status === 404) missing.add(name); continue; }
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
      return file;
    } catch { /* offline / timeout — try the next name, else skip */ }
  }
  return null;
}

type Piece = { kind: "text"; text: string; w: number } | { kind: "emoji"; png: string; w: number };

let graphSeq = 0;

/**
 * Filters drawing `text` (which contains emoji) centred on (xPct, yPct),
 * wrapped to the frame width like captionDrawtext. `enable` is an optional
 * timeline expression such as `between(t,1,4)`. Returns null when the font
 * can't be measured, so the caller can fall back to plain drawtext.
 */
export async function emojiTextFilters(o: {
  text: string; xPct: number; yPct: number; outW: number; outH: number;
  fontPath: string; sizeMul: number; style: TextStyle; enable?: string;
}): Promise<string[] | null> {
  const metrics = o.fontPath ? fontMetrics(o.fontPath) : null;
  if (!metrics) return null;
  const { style } = o;
  const fs = captionGeometry(1, o.outH, o.sizeMul, style).fontsize;
  const emojiSize = Math.round(fs * 1.05);
  const emojiAdvance = Math.round(fs * 1.2);

  // Words → pieces (text runs and emoji), measured.
  const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const toPieces = async (word: string): Promise<Piece[]> => {
    const out: Piece[] = [];
    let run = "";
    const flush = () => { if (run) { out.push({ kind: "text", text: run, w: metrics.measure(run, fs) }); run = ""; } };
    for (const { segment } of seg.segment(word)) {
      if (!EMOJI_RE.test(segment)) { run += segment; continue; }
      flush();
      const png = await emojiPng(segment);
      if (png) out.push({ kind: "emoji", png, w: emojiAdvance }); // unavailable emoji are dropped, not boxed
    }
    flush();
    return out;
  };
  const spaceW = metrics.measure(" ", fs);
  const maxW = o.outW * captionGeometry(1, o.outH, o.sizeMul, style).maxWidth;

  // Greedy wrap by measured width (explicit newlines kept).
  const lines: Piece[][] = [];
  for (const para of styleCase(o.text, style).split(/\r?\n/)) {
    let line: Piece[] = [];
    let lineW = 0;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const pieces = await toPieces(word);
      if (!pieces.length) continue;
      const w = pieces.reduce((n, p) => n + p.w, 0);
      if (line.length && lineW + spaceW + w > maxW) { lines.push(line); line = []; lineW = 0; }
      if (line.length) { line.push({ kind: "text", text: " ", w: spaceW }); lineW += spaceW; }
      line.push(...pieces); lineW += w;
    }
    if (line.length) lines.push(line);
  }
  if (!lines.length) return [];

  // Merge neighbouring text pieces into single drawtext runs.
  const merged = lines.map((ln) => ln.reduce<Piece[]>((acc, p) => {
    const last = acc[acc.length - 1];
    if (p.kind === "text" && last?.kind === "text") acc[acc.length - 1] = { kind: "text", text: last.text + p.text, w: last.w + p.w };
    else acc.push(p);
    return acc;
  }, []));

  const geo = captionGeometry(merged.length, o.outH, o.sizeMul, style);
  const cx = (Math.max(0, Math.min(100, o.xPct)) / 100) * o.outW;
  const cy = (Math.max(0, Math.min(100, o.yPct)) / 100) * o.outH;
  const en = o.enable ? `:enable='${o.enable}'` : "";
  const font = fontfileOpt(o.fontPath);
  const textOpts = `fontsize=${fs}:${styleDrawOptions(style, fs, true)}`;
  const asc = (metrics.ascender / metrics.upm) * fs;
  const desc = (-metrics.descender / metrics.upm) * fs;
  const tag = `em${++graphSeq}`;
  const filters: string[] = [];
  let k = 0;

  merged.forEach((line, li) => {
    const lineW = line.reduce((n, p) => n + p.w, 0);
    const left = Math.round(cx - lineW / 2);
    const base = Math.round(cy + geo.baseline(li));
    // Box template: one box behind the whole line (text runs skip their own).
    if (style.template === "box") {
      const pad = Math.round(fs * 0.28);
      // Vertical padding shrinks to fit the line pitch so stacked boxes
      // keep a small gap instead of overlapping.
      const padY = Math.max(2, Math.min(pad, Math.floor((geo.lineH - (asc + desc)) / 2 - fs * 0.05)));
      const op = ((style.boxOpacity ?? 62) / 100).toFixed(2);
      const color = (style.boxColor ?? "000000").replace(/[^0-9a-fA-F]/g, "").padEnd(6, "0").slice(0, 6);
      filters.push(
        `drawbox=x=${left - pad}:y=${Math.round(base - asc - padY)}:w=${lineW + pad * 2}:h=${Math.round(asc + desc + padY * 2)}` +
        `:color=0x${color}@${op}:t=fill${en}`,
      );
    }
    let x = left;
    for (const p of line) {
      if (p.kind === "text") {
        // drawtext skips a run's leading whitespace, so step over it here.
        const lead = p.text.match(/^\s*/)![0];
        const body = p.text.trim();
        if (body) {
          const tx = x + (lead ? metrics.measure(lead, fs) : 0);
          filters.push(`drawtext=${font}expansion=none:text=${escapeDrawtext(body)}:x=${tx}:y=${base}-ascent:${textOpts}${en}`);
        }
      } else {
        // Centre the image in its advance; vertically on the text's mid-height.
        const ex = x + Math.round((p.w - emojiSize) / 2);
        const ey = Math.round(base - fs * 0.36 - emojiSize / 2);
        const a = `${tag}b${k}`, b = `${tag}i${k}`;
        filters.push(
          `null[${a}];movie=filename='${filterPath(p.png)}',scale=${emojiSize}:${emojiSize}:flags=lanczos,format=rgba[${b}];` +
          `[${a}][${b}]overlay=x=${ex}:y=${ey}${en}`,
        );
        k++;
      }
      x += p.w;
    }
  });
  return filters;
}
