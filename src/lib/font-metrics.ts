// Minimal, dependency-free TrueType/OpenType metrics reader (server-only).
//
// Used to lay out text that ffmpeg's drawtext can't draw on its own (lines
// containing emoji): we need each text run's width *as drawtext renders it*
// to place the emoji images between runs. drawtext (ffmpeg 4.x, FreeType)
// advances by each glyph's hinted advance (whole pixels) and kerns only via
// the legacy `kern` table — so that's exactly what this measures. Reads
// head / hhea / hmtx / cmap (formats 4 + 12) / kern (format 0), and the first
// face of a .ttc collection.
import { readFileSync } from "fs";

export type FontMetrics = {
  upm: number;
  ascender: number;   // font units, positive
  descender: number;  // font units, negative
  /** Width in px of `text` at `fontsize`, matching drawtext's layout. */
  measure: (text: string, fontsize: number) => number;
};

const cache = new Map<string, FontMetrics | null>();

export function fontMetrics(fontPath: string): FontMetrics | null {
  if (cache.has(fontPath)) return cache.get(fontPath)!;
  let m: FontMetrics | null = null;
  try { m = parse(readFileSync(fontPath)); } catch { m = null; }
  cache.set(fontPath, m);
  return m;
}

function parse(buf: Buffer): FontMetrics | null {
  let base = 0;
  if (buf.toString("latin1", 0, 4) === "ttcf") base = buf.readUInt32BE(12); // first face
  const numTables = buf.readUInt16BE(base + 4);
  const tables: Record<string, number> = {};
  for (let i = 0; i < numTables; i++) {
    const rec = base + 12 + i * 16;
    tables[buf.toString("latin1", rec, rec + 4)] = buf.readUInt32BE(rec + 8);
  }
  const { head, hhea, hmtx, cmap, kern } = tables;
  if (head == null || hhea == null || hmtx == null || cmap == null) return null;

  const upm = buf.readUInt16BE(head + 18) || 1000;
  const ascender = buf.readInt16BE(hhea + 4);
  const descender = buf.readInt16BE(hhea + 6);
  const numHMetrics = buf.readUInt16BE(hhea + 34);
  const advanceOf = (gid: number) =>
    buf.readUInt16BE(hmtx + Math.min(gid, numHMetrics - 1) * 4);

  const glyphOf = cmapLookup(buf, cmap);

  // Legacy kern table, format 0 subtables (horizontal) only.
  const kernPairs = new Map<number, number>();
  if (kern != null) {
    const nSub = buf.readUInt16BE(kern + 2);
    let off = kern + 4;
    for (let s = 0; s < nSub; s++) {
      const len = buf.readUInt16BE(off + 2);
      const coverage = buf.readUInt16BE(off + 4);
      const format = coverage >> 8;
      if (format === 0 && (coverage & 1)) {
        const nPairs = buf.readUInt16BE(off + 6);
        for (let p = 0; p < nPairs; p++) {
          const r = off + 14 + p * 6;
          kernPairs.set(buf.readUInt16BE(r) * 65536 + buf.readUInt16BE(r + 2), buf.readInt16BE(r + 4));
        }
      }
      off += len;
    }
  }

  const measure = (text: string, fontsize: number) => {
    const scale = fontsize / upm;
    let w = 0;
    let prev = -1;
    for (const ch of text) {
      const gid = glyphOf(ch.codePointAt(0)!);
      if (prev >= 0 && kernPairs.size) {
        const k = kernPairs.get(prev * 65536 + gid);
        if (k) w += Math.round(k * scale);
      }
      // FreeType's hinted advance is rounded to whole pixels per glyph.
      w += Math.round(advanceOf(gid) * scale);
      prev = gid;
    }
    return w;
  };

  return { upm, ascender, descender, measure };
}

// Best Unicode cmap subtable → codepoint-to-glyph lookup (0 = .notdef).
function cmapLookup(buf: Buffer, cmap: number): (cp: number) => number {
  const n = buf.readUInt16BE(cmap + 2);
  let f12 = -1, f4 = -1;
  for (let i = 0; i < n; i++) {
    const rec = cmap + 4 + i * 8;
    const platform = buf.readUInt16BE(rec), enc = buf.readUInt16BE(rec + 2);
    const sub = cmap + buf.readUInt32BE(rec + 4);
    const format = buf.readUInt16BE(sub);
    const unicode = platform === 0 || (platform === 3 && (enc === 1 || enc === 10));
    if (!unicode) continue;
    if (format === 12 && f12 < 0) f12 = sub;
    if (format === 4 && f4 < 0) f4 = sub;
  }
  const memo = new Map<number, number>();
  const look = (cp: number): number => {
    if (f12 >= 0) {
      const groups = buf.readUInt32BE(f12 + 12);
      let lo = 0, hi = groups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = f12 + 16 + mid * 12;
        const start = buf.readUInt32BE(g), end = buf.readUInt32BE(g + 4);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return buf.readUInt32BE(g + 8) + (cp - start);
      }
      return 0;
    }
    if (f4 >= 0 && cp <= 0xffff) {
      const segX2 = buf.readUInt16BE(f4 + 6);
      const ends = f4 + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let i = 0; i < segX2; i += 2) {
        if (cp > buf.readUInt16BE(ends + i)) continue;
        const start = buf.readUInt16BE(starts + i);
        if (cp < start) return 0;
        const delta = buf.readInt16BE(deltas + i);
        const ro = buf.readUInt16BE(ranges + i);
        if (ro === 0) return (cp + delta) & 0xffff;
        const gi = buf.readUInt16BE(ranges + i + ro + (cp - start) * 2);
        return gi === 0 ? 0 : (gi + delta) & 0xffff;
      }
    }
    return 0;
  };
  return (cp) => {
    let g = memo.get(cp);
    if (g === undefined) { g = look(cp); memo.set(cp, g); }
    return g;
  };
}
