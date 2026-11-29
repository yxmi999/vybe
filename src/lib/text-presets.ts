// Text looks ("typography presets"): a TextStyle plus, optionally, the
// animated-subtitle look and highlight colour. Built-ins ship with the app;
// users save their own (text_presets table, /api/text-presets). Pure module —
// safe on client and server.
import { sanitizeTextStyle, type TextStyle } from "./clip-filters";
import { sanitizeSubtitleLook, type SubtitleLook } from "./subtitle-look";

export type TextPresetData = {
  textStyle: TextStyle;
  subtitleLook?: SubtitleLook;
  highlight?: string;          // active-word colour, RRGGBB
};
export type TextPreset = { id: string; name: string; builtin: boolean; data: TextPresetData };

export function sanitizePresetData(v: unknown): TextPresetData {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const out: TextPresetData = { textStyle: sanitizeTextStyle(o.textStyle) };
  if (o.subtitleLook && typeof o.subtitleLook === "object") out.subtitleLook = sanitizeSubtitleLook(o.subtitleLook);
  const h = String(o.highlight ?? "").replace(/[^0-9a-fA-F]/g, "").slice(0, 6).toUpperCase();
  if (h.length === 6) out.highlight = h;
  return out;
}

const look = (l: Partial<SubtitleLook>): SubtitleLook =>
  sanitizeSubtitleLook({ wordsPerLine: 0, uppercase: false, outline: 1, activeMode: "color", pop: false, ...l });
const lib = (id: string, family: string, weight = 400) => ({ kind: "lib" as const, id, family, weight });

const B = (id: string, name: string, data: TextPresetData): TextPreset => ({ id: `builtin:${id}`, name, builtin: true, data });

export const BUILTIN_TEXT_PRESETS: TextPreset[] = [
  B("classic", "Classic", {
    textStyle: { font: "bold", color: "FFFFFF", template: "outline" },
    subtitleLook: look({}), highlight: "FFE000",
  }),
  B("punch", "Yellow Punch", {
    textStyle: { font: "bold", color: "FFE000", template: "pop", uppercase: true },
    subtitleLook: look({ wordsPerLine: 3, uppercase: true, activeMode: "scale", pop: true }), highlight: "FFFFFF",
  }),
  B("podcast", "Podcast", {
    textStyle: { font: "sans", color: "FFFFFF", template: "outline", strokeWidth: 0.75 },
    subtitleLook: look({ wordsPerLine: 4, activeMode: "box" }), highlight: "7C3AED",
  }),
  B("clean-box", "Clean Box", {
    textStyle: { font: "sans", color: "FFFFFF", template: "box", boxColor: "000000", boxOpacity: 70 },
    subtitleLook: look({ wordsPerLine: 5 }), highlight: "32ADE6",
  }),
  B("highlighter", "Highlighter", {
    textStyle: { font: "bold", color: "111111", template: "box", boxColor: "FFE000", boxOpacity: 100 },
    subtitleLook: look({ wordsPerLine: 3 }), highlight: "FF2D92",
  }),
  B("alert", "Red Alert", {
    textStyle: { font: "impact", color: "FFFFFF", template: "box", boxColor: "E11D2E", boxOpacity: 95, uppercase: true },
    subtitleLook: look({ wordsPerLine: 2, uppercase: true, pop: true }), highlight: "FFE000",
  }),
  B("tall", "Tall & Loud", {
    textStyle: { font: "condensed", color: "FFFFFF", template: "outline", strokeWidth: 1.6, uppercase: true },
    subtitleLook: look({ wordsPerLine: 2, uppercase: true, activeMode: "scale" }), highlight: "34C759",
  }),
  B("comic", "Comic", {
    textStyle: { font: "round", color: "FFFFFF", template: "pop", customFont: lib("bangers", "Bangers"), uppercase: true },
    subtitleLook: look({ wordsPerLine: 3, uppercase: true, pop: true }), highlight: "FFE000",
  }),
  B("bubbly", "Bubbly", {
    textStyle: { font: "round", color: "FFFFFF", template: "pop", customFont: lib("luckiest-guy", "Luckiest Guy"), outlineColor: "3B0764" },
    subtitleLook: look({ wordsPerLine: 3, activeMode: "scale", pop: true }), highlight: "FF2D92",
  }),
  B("neon", "Neon Gamer", {
    textStyle: { font: "impact", color: "00E5FF", template: "outline", customFont: lib("russo-one", "Russo One"), outlineColor: "1E1B4B", strokeWidth: 1.4 },
    subtitleLook: look({ wordsPerLine: 3, uppercase: true }), highlight: "FF2D92",
  }),
  B("retro", "Retro Pixel", {
    textStyle: { font: "mono", color: "FFFFFF", template: "shadow", customFont: lib("press-start-2p", "Press Start 2P"), outlineColor: "FF2D92" },
    subtitleLook: look({ wordsPerLine: 2, uppercase: true }), highlight: "FFE000",
  }),
  B("minimal", "Minimal", {
    textStyle: { font: "sans", color: "FFFFFF", template: "shadow" },
    subtitleLook: look({ wordsPerLine: 6, outline: 0 }), highlight: "FFFFFF",
  }),
  B("story", "Storyteller", {
    textStyle: { font: "serif", color: "FFF7E6", template: "shadow", customFont: lib("playfair-display", "Playfair Display", 700) },
    subtitleLook: look({ wordsPerLine: 5 }), highlight: "F59E0B",
  }),
  B("note", "Marker Note", {
    textStyle: { font: "marker", color: "FFFFFF", template: "outline", strokeWidth: 0.8 },
    subtitleLook: look({ wordsPerLine: 4 }), highlight: "FFE000",
  }),
];
