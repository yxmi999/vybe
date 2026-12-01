// Keyword matching for highlight scans — tuned for how chat (and speech
// transcripts) actually write things, not for exact text:
//
//   • case, accents and punctuation ignored           "Big Win!!" ≈ "big win"
//   • stretched letters collapse                     "WINNNNN" ≈ "win", "biiig" ≈ "big"
//   • words match as prefixes (3 letters)            "win" ≈ "wins", "winning", "winner"
//   • 4+ letters match inside words (emote variants) "clap" ≈ "peepoClap", "EZClap"
//   • phrases match glued together too              "big win" ≈ "bigwin", "#BIGWIN"
//   • emotes match by name                           "[emote:123:POGGERS]" ≈ "pog"
//   • multipliers: "100x" matches any ≥100×          "x500", "1,000x", "2.5kx", "1000 x"
//
// One-/two-letter keywords ("W", "GG") match whole words only, so they don't
// fire inside every other word.

type Matcher =
  | { kind: "mult"; min: number; label: string }
  | { kind: "phrase"; tokens: string[]; compact: string; label: string }
  | { kind: "raw"; text: string; label: string };   // emoji / symbols: exact text

const EMOTE_RE = /\[emote:\d+:([A-Za-z0-9_]+)\]/g;

/** Lowercase, de-accent, emote markup → names, punctuation → spaces, stretched letters collapsed. */
export function normalizeText(s: string): string {
  return String(s ?? "")
    .replace(EMOTE_RE, " $1 ")
    .toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/(\d),(\d{3})/g, "$1$2")          // 1,000 → 1000
    .replace(/(\d)\s+x\b/g, "$1x")             // "1000 x" → "1000x"
    .replace(/\bx\s+(\d)/g, "x$1")             // "x 1000" → "x1000"
    .replace(/[^a-z0-9.\s]+/g, " ")
    .replace(/(?<!\d)\.|\.(?!\d)/g, " ")       // keep decimal points only
    .replace(/([a-z])\1+/g, "$1")              // winnnn → win, good → god (both sides alike)
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(s: string): string[] {
  const n = normalizeText(s);
  return n ? n.split(" ") : [];
}

// "1000x", "x1000", "2.5kx", "x1k" → 1000 / 1000 / 2500 / 1000; anything else → null.
function multiplierOf(token: string): number | null {
  const m = token.match(/^(?:x(\d+(?:\.\d+)?)(k?)|(\d+(?:\.\d+)?)(k?)x)$/);
  if (!m) return null;
  const n = Number(m[1] ?? m[3]) * ((m[2] || m[4]) ? 1000 : 1);
  return Number.isFinite(n) ? n : null;
}

function compile(keyword: string): Matcher | null {
  const label = keyword.trim();
  const raw = label.toLowerCase().replace(/\s+/g, "").replace(/\+$/, "").replace(/,/g, "");
  const mult = multiplierOf(raw);
  if (mult != null && mult > 1) return { kind: "mult", min: mult, label };
  const toks = tokens(label);
  if (toks.length === 0) return label ? { kind: "raw", text: label, label } : null;
  return { kind: "phrase", tokens: toks, compact: toks.join(""), label };
}

const cache = new Map<string, Matcher[]>();
function compiled(keywords: string[]): Matcher[] {
  const key = keywords.join("\u0001");
  let m = cache.get(key);
  if (!m) {
    m = keywords.map(compile).filter((x): x is Matcher => !!x);
    if (cache.size > 200) cache.clear();
    cache.set(key, m);
  }
  return m;
}

// 1–2 letters: whole word. 3: word start ("win" → "winning"). 4+: anywhere in
// the word, so emote names match their variants ("clap" → "peepoclap",
// "ezclap", "clapping"; "pog" → "poggers").
const wordMatches = (kw: string, word: string) =>
  kw.length >= 4 ? word.includes(kw) : kw.length === 3 ? word.startsWith(kw) : word === kw;

function matchOne(m: Matcher, toks: string[], compactText: string, original: string): boolean {
  if (m.kind === "raw") return original.includes(m.text);
  if (m.kind === "mult") return toks.some((t) => { const v = multiplierOf(t); return v != null && v >= m.min; });
  const k = m.tokens;
  for (let i = 0; i + k.length <= toks.length; i++) {
    let ok = true;
    for (let j = 0; j < k.length && ok; j++) ok = wordMatches(k[j], toks[i + j]);
    if (ok) return true;
  }
  // Glued phrases / hashtags: "bigwin", "#maxwin". Only for multi-word or
  // long keywords — a short one glued into text would match by accident.
  return (k.length > 1 || m.compact.length >= 5) && compactText.includes(m.compact);
}

/** Which of the keywords (original spelling) appear in this text. */
export function whichKeywords(text: string, keywords: string[]): string[] {
  if (keywords.length === 0) return [];
  const toks = tokens(text);
  const compactText = toks.join("");
  return compiled(keywords).filter((m) => matchOne(m, toks, compactText, text)).map((m) => m.label);
}

/** True when any keyword appears in the text. */
export function matchesKeywordList(text: string, keywords: string[]): boolean {
  if (keywords.length === 0) return false;
  const toks = tokens(text);
  const compactText = toks.join("");
  return compiled(keywords).some((m) => matchOne(m, toks, compactText, text));
}

/**
 * Where keywords occur in a list of spoken words (e.g. Whisper's timed
 * words): each hit as the keyword plus the [from, to] word indices it spans,
 * so the caller can measure how loudly those exact words were said.
 */
export function keywordSpans(words: string[], keywords: string[]): { keyword: string; from: number; to: number }[] {
  if (keywords.length === 0 || words.length === 0) return [];
  // Flatten to normalized tokens, remembering which word each came from.
  const toks: string[] = [];
  const owner: number[] = [];
  words.forEach((w, i) => { for (const t of tokens(w)) { toks.push(t); owner.push(i); } });
  const out: { keyword: string; from: number; to: number }[] = [];
  for (const m of compiled(keywords)) {
    if (m.kind === "raw") continue;   // emoji etc. aren't spoken
    if (m.kind === "mult") {
      toks.forEach((t, i) => { const v = multiplierOf(t); if (v != null && v >= m.min) out.push({ keyword: m.label, from: owner[i], to: owner[i] }); });
      continue;
    }
    const k = m.tokens;
    for (let i = 0; i + k.length <= toks.length; i++) {
      let ok = true;
      for (let j = 0; j < k.length && ok; j++) ok = wordMatches(k[j], toks[i + j]);
      if (ok) out.push({ keyword: m.label, from: owner[i], to: owner[i + k.length - 1] });
    }
    // Glued in one spoken word ("letsgo").
    if (k.length > 1) words.forEach((w, i) => { if (tokens(w).join("").includes(m.compact)) out.push({ keyword: m.label, from: i, to: i }); });
  }
  return out;
}
