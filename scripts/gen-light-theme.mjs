// Generates src/app/theme-light.css — the light theme.
//
// The app is styled dark-first with Tailwind utilities (text-white/45,
// bg-white/[0.04], zinc-400, violet-300 …). Tailwind v4 renders every one of
// those through a CSS variable, so instead of touching every component the
// light theme redefines the variables under `html.light`:
//   • white ⇄ near-black (so "white at 45%" text becomes "ink at 45%")
//   • neutral scales (zinc, gray …) reversed (50⇄950 … 500 stays)
//   • colour scales remapped (CHROMA_MAP): the light tints used as text on
//     dark (200–400) become deep, readable shades; 500–700 (solid buttons,
//     tints) keep their real values so accents stay vivid; 800–950 (dark
//     tinted panels) become light tints
//   • the dark surface tokens (--d08 … --d1d) become light surfaces
//   • white-on-accent buttons keep white text; faint ink text/borders get an
//     alpha boost (scanned from src — dark ink at 30% reads far weaker on a
//     light page than white at 30% does on black); cards get a soft shadow
// `.keep-dark` restores the dark values inside it (video stages, landing).
//
// Run: node scripts/gen-light-theme.mjs   (re-run after changing palettes)
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const twTheme = readFileSync(path.join(root, "node_modules/tailwindcss/theme.css"), "utf8");
const globals = readFileSync(path.join(root, "src/app/globals.css"), "utf8");

const PALETTES = ["red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky", "blue",
  "indigo", "violet", "purple", "fuchsia", "pink", "rose", "slate", "gray", "zinc", "neutral", "stone"];
const STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];

// Project overrides (globals.css @theme) win over Tailwind's defaults.
const values = {};
for (const src of [twTheme, globals]) {
  for (const m of src.matchAll(/--color-([a-z]+)-(\d+):\s*([^;]+);/g)) values[`${m[1]}-${m[2]}`] = m[3].trim();
}

// Dark surfaces (hex in the old classes) → light surfaces. In dark, lighter
// = more elevated; in light, elevated surfaces are white over a grey page.
export const SURFACES = {
  d08: ["#080808", "#eeeef1"],
  d0a: ["#0a0a0a", "#f3f3f5"],
  d0b: ["#0b0b0b", "#f5f5f7"],
  d0c: ["#0c0c0c", "#fafafb"],
  d0e: ["#0e0e0e", "#fbfbfc"],
  d0f: ["#0f0f0f", "#fcfcfd"],
  d11: ["#111111", "#ffffff"],
  d12: ["#121212", "#ffffff"],
  d14: ["#141414", "#ffffff"],
  d16: ["#161616", "#f2f2f5"],
  d1a: ["#1a1a1a", "#ececf0"],
  d1c: ["#1c1c1c", "#e7e7ec"],
  d1d: ["#1d1d1d", "#e2e2e8"],
};

const lines = (pick) => {
  const out = [];
  for (const p of PALETTES) for (const s of STEPS) {
    const v = pick(p, s);
    if (v) out.push(`  --color-${p}-${s}: ${v};`);
  }
  return out;
};
const mirror = (s) => STEPS[STEPS.length - 1 - STEPS.indexOf(s)];
const NEUTRALS = new Set(["slate", "gray", "zinc", "neutral", "stone"]);
const CHROMA_MAP = { 50: 950, 100: 900, 200: 900, 300: 800, 400: 700, 500: 500, 600: 600, 700: 700, 800: 200, 900: 100, 950: 50 };
const lightStep = (p, s) => (NEUTRALS.has(p) ? mirror(s) : CHROMA_MAP[s]);

// ── Alpha boosts for ink utilities actually used in the codebase ──────
function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const full = path.join(dir, f);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx|ts|jsx|js)$/.test(f)) out.push(full);
  }
  return out;
}
const used = new Set();
for (const f of walk(path.join(root, "src"))) {
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(/(?<![\w-])((?:hover:|group-hover:|placeholder:)?)(text|border|divide)-white\/(\d+|\[0?\.\d+\])(?![\w\]])/g)) used.add(m[0]);
}
const esc = (c) => c.replace(/[:/\[\].]/g, (ch) => "\\" + ch);
const alphaOf = (a) => (a.startsWith("[") ? parseFloat(a.slice(1, -1)) : parseInt(a, 10) / 100);
const pct = (a) => `${Math.round(Math.min(1, a) * 1000) / 10}%`;
const NOT_DARK = ":where(:not(.keep-dark *))";
const boosts = [];
for (const cls of [...used].sort()) {
  const [, variant, kind, raw] = cls.match(/^((?:[a-z-]+:)?)(text|border|divide)-white\/(.+)$/);
  const a = alphaOf(raw);
  const b = kind === "text" ? Math.pow(a, 0.62) : a * 1.5;
  if (b - a < 0.005) continue;
  const mix = `color-mix(in oklab, var(--color-white) ${pct(b)}, transparent)`;
  const sel = `html.light .${esc(cls)}${NOT_DARK}`;
  if (kind === "divide") boosts.push(`${sel} > :not(:last-child) { border-color: ${mix}; }`);
  else {
    const prop = kind === "text" ? "color" : "border-color";
    if (variant === "hover:") boosts.push(`@media (hover: hover) { ${sel}:hover { ${prop}: ${mix}; } }`);
    else if (variant === "group-hover:") boosts.push(`@media (hover: hover) { ${sel}:is(:where(.group):hover *) { ${prop}: ${mix}; } }`);
    else if (variant === "placeholder:") boosts.push(`${sel}::placeholder { ${prop}: ${mix}; }`);
    else boosts.push(`${sel} { ${prop}: ${mix}; }`);
  }
}

// Solid accent fills (bg-violet-600 …) carry white text in the dark design;
// keep it white (and black/white tints inside) instead of flipping to ink.
const accentFill = PALETTES.filter((p) => !NEUTRALS.has(p))
  .flatMap((p) => [500, 600, 700].flatMap((s) => [`.bg-${p}-${s}`, `.from-${p}-${s}`]))
  .join(",");

const css = `/* GENERATED by scripts/gen-light-theme.mjs — do not edit by hand. */

html.light {
  color-scheme: light;
  --background: #f3f3f5;
  --foreground: #16161b;
  --color-white: #121218;
  --color-black: #ffffff;
${Object.entries(SURFACES).map(([k, [, l]]) => `  --${k}: ${l};`).join("\n")}
${lines((p, s) => values[`${p}-${lightStep(p, s)}`]).join("\n")}
}

/* In Tailwind's utilities layer so variant utilities (hover:, focus: …)
   still win by specificity — unlayered CSS would beat every utility. */
@layer utilities {
/* White text on solid accent fills. */
html.light :is(${accentFill}) {
  --color-white: #ffffff;
  --color-black: #000000;
}

/* Elevated cards: a soft lift instead of the dark theme's lighter fill. */
html.light :is(.bg-d11, .bg-d12, .bg-d14, .from-d16)[class*="rounded"]:not([class*="shadow"])${NOT_DARK} {
  box-shadow: 0 1px 2px rgb(20 20 30 / 0.04), 0 4px 16px -6px rgb(20 20 30 / 0.08);
}

/* Faint ink reads weaker on light than faint white on black — boost it. */
${boosts.join("\n")}
}

/* Restore the dark theme inside .keep-dark (video stages, marketing pages). */
html.light .keep-dark {
  color-scheme: dark;
  color: var(--foreground);
  --background: #0a0a0a;
  --foreground: #ededed;
  --color-white: #ffffff;
  --color-black: #000000;
${Object.entries(SURFACES).map(([k, [d]]) => `  --${k}: ${d};`).join("\n")}
${lines((p, s) => values[`${p}-${s}`]).join("\n")}
}
`;
writeFileSync(path.join(root, "src/app/theme-light.css"), css);
console.log(`wrote src/app/theme-light.css (${css.length} bytes)`);
