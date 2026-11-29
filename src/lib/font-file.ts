// Minimal TrueType/OpenType inspection: is this buffer a font we can burn in,
// and what is its internal family name? libass (animated subtitles) picks
// fonts by that name, so a downloaded or uploaded file is only usable if we
// pass libass the name written inside it — not the label the user sees.
// Pure, no dependencies; reads just the table directory and the `name` table.

export type FontInfo = { format: "ttf" | "otf"; family: string; subfamily: string; fullName: string };

const MAX_TABLES = 64;

export function fontFormat(buf: Buffer): "ttf" | "otf" | null {
  if (buf.length < 12) return null;
  const tag = buf.readUInt32BE(0);
  if (tag === 0x00010000 || tag === 0x74727565 /* 'true' */) return "ttf";
  if (tag === 0x4f54544f /* 'OTTO' */) return "otf";
  return null; // collections (ttcf), woff/woff2 and anything else: unsupported
}

function decodeName(buf: Buffer, platform: number, start: number, len: number): string {
  const bytes = buf.subarray(start, start + len);
  if (platform === 0 || platform === 3) {
    // UTF-16BE
    let s = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes.readUInt16BE(i));
    return s;
  }
  return bytes.toString("latin1"); // Mac Roman ≈ latin1 for font names
}

/** Parse the name table. Returns null when the buffer isn't a usable font. */
export function readFontInfo(buf: Buffer): FontInfo | null {
  const format = fontFormat(buf);
  if (!format) return null;
  try {
    const numTables = Math.min(buf.readUInt16BE(4), MAX_TABLES);
    let nameOff = -1;
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      if (rec + 16 > buf.length) return null;
      if (buf.toString("latin1", rec, rec + 4) === "name") { nameOff = buf.readUInt32BE(rec + 8); break; }
    }
    if (nameOff < 0 || nameOff + 6 > buf.length) return null;
    const count = buf.readUInt16BE(nameOff + 2);
    const strOff = nameOff + buf.readUInt16BE(nameOff + 4);
    // Best candidate per nameID: Windows/English first, then any Windows, then Mac.
    const best: Record<number, { score: number; value: string }> = {};
    for (let i = 0; i < Math.min(count, 512); i++) {
      const r = nameOff + 6 + i * 12;
      if (r + 12 > buf.length) break;
      const platform = buf.readUInt16BE(r);
      const lang = buf.readUInt16BE(r + 4);
      const nameId = buf.readUInt16BE(r + 6);
      const len = buf.readUInt16BE(r + 8);
      const off = buf.readUInt16BE(r + 10);
      if (![1, 2, 4].includes(nameId) || strOff + off + len > buf.length) continue;
      const score = platform === 3 ? (lang === 0x409 ? 3 : 2) : platform === 1 ? 1 : 0;
      if ((best[nameId]?.score ?? -1) >= score) continue;
      const value = decodeName(buf, platform, strOff + off, len).replace(/[\u0000-\u001f]/g, "").trim();
      if (value) best[nameId] = { score, value };
    }
    const family = best[1]?.value;
    if (!family) return null;
    return { format, family: family.slice(0, 64), subfamily: best[2]?.value ?? "Regular", fullName: best[4]?.value ?? family };
  } catch {
    return null;
  }
}
