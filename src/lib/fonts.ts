// Server side of custom text fonts.
//
//   • Library fonts — the open-source Fontsource catalogue (≈2,000 Google /
//     open fonts, no API key). The catalogue is fetched once a day and cached
//     in memory; files come from the jsDelivr Fontsource CDN as static TTFs,
//     always built from a validated id + weight (never a client-supplied URL).
//   • User fonts — TTF/OTF files a user uploaded (user_fonts), looked up by
//     row id AND owner at render time.
//
// Either way the file is cached on disk in its own folder (libass gets that
// folder as `fontsdir`) and its internal family name is read from the file.
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import { userFonts } from "./schema";
import { readFontInfo } from "./font-file";
import { resolveToTempFile } from "./storage";
import type { CustomFont } from "./clip-filters";

export type LibraryFont = { id: string; family: string; category: string; weights: number[] };

const CATALOG_URL = "https://api.fontsource.org/v1/fonts?subsets=latin";
const CATALOG_TTL_MS = 24 * 3600_000;
const LIB_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
let catalog: { at: number; fonts: LibraryFont[] } | null = null;
let inflight: Promise<LibraryFont[]> | null = null;

// Shown first (before any search): fonts that read well as short-form captions.
export const FEATURED_FONTS = [
  "montserrat", "poppins", "inter", "bebas-neue", "anton", "oswald", "archivo-black", "league-spartan",
  "bangers", "luckiest-guy", "titan-one", "lilita-one", "bungee", "chewy", "fredoka", "paytone-one",
  "russo-one", "black-ops-one", "dela-gothic-one", "rubik-mono-one", "press-start-2p", "staatliches",
  "permanent-marker", "caveat", "pacifico", "lobster", "righteous", "alfa-slab-one", "playfair-display", "dm-serif-display",
];

export async function fontCatalog(): Promise<LibraryFont[]> {
  if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.fonts;
  inflight ??= (async () => {
    try {
      const res = await fetch(CATALOG_URL, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`font catalogue HTTP ${res.status}`);
      const raw = (await res.json()) as { id?: string; family?: string; category?: string; weights?: number[]; styles?: string[] }[];
      const fonts = raw
        .filter((f) => f.id && LIB_ID.test(f.id) && f.family && f.category !== "icons" && (f.styles ?? ["normal"]).includes("normal"))
        .map((f) => ({ id: f.id!, family: f.family!, category: f.category ?? "other", weights: (f.weights ?? [400]).filter((w) => w >= 100 && w <= 900) }));
      catalog = { at: Date.now(), fonts };
      return fonts;
    } catch (err) {
      // Serve a stale catalogue over none at all.
      if (catalog) return catalog.fonts;
      throw err;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export const libFontFileUrl = (id: string, weight: number, ext: "ttf" | "woff2" = "ttf") =>
  `https://cdn.jsdelivr.net/fontsource/fonts/${id}@latest/latin-${weight}-normal.${ext}`;

const CACHE_DIR = path.join(os.tmpdir(), "vybe-fonts");
const MAX_FONT_BYTES = 8 * 1024 * 1024;

export type ResolvedFont = { path: string; family: string; bold: 0 | 1 };

const memo = new Map<string, ResolvedFont>();

async function cached(key: string, fetchTo: (file: string) => Promise<void>): Promise<ResolvedFont | null> {
  const hit = memo.get(key);
  if (hit && existsSync(hit.path)) return hit;
  const dir = path.join(CACHE_DIR, key);
  const file = path.join(dir, "font.ttf");
  if (!existsSync(file)) {
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.part`;
    await fetchTo(tmp);
    const buf = await readFile(tmp);
    if (buf.length > MAX_FONT_BYTES || !readFontInfo(buf)) return null;
    await writeFile(file, buf);
  }
  const info = readFontInfo(await readFile(file));
  if (!info) return null;
  const r: ResolvedFont = { path: file, family: info.family, bold: /bold|black|heavy/i.test(info.subfamily) ? 1 : 0 };
  memo.set(key, r);
  return r;
}

/**
 * Local file + internal family for a style's custom font, or null to fall
 * back to the bundled font (unknown id, not the user's font, download or
 * parse failure). Never throws.
 */
export async function resolveCustomFont(cf: CustomFont | undefined, userId: number | undefined): Promise<ResolvedFont | null> {
  if (!cf) return null;
  try {
    if (cf.kind === "lib") {
      if (!LIB_ID.test(cf.id)) return null;
      return await cached(`lib-${cf.id}-${cf.weight}`, async (file) => {
        const res = await fetch(libFontFileUrl(cf.id, cf.weight), { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`font download HTTP ${res.status}`);
        await writeFile(file, Buffer.from(await res.arrayBuffer()));
      });
    }
    if (!userId) return null;
    const [row] = await db.select().from(userFonts)
      .where(and(eq(userFonts.id, cf.id), eq(userFonts.userId, userId))).limit(1);
    if (!row) return null;
    return await cached(`user-${row.id}`, (file) => resolveToTempFile(row.url, file));
  } catch (err) {
    console.error("[fonts] custom font unavailable, using the bundled one:", err instanceof Error ? err.message : err);
    return null;
  }
}

// Tables are created by migrate.ts on /api/init; this covers a DB that hasn't
// hit it since the feature shipped (same approach as ensureStylesTable).
let ensured = false;
export async function ensureTypographyTables(): Promise<void> {
  if (ensured) return;
  const { client } = await import("./db");
  await client.execute(`CREATE TABLE IF NOT EXISTS user_fonts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    family TEXT NOT NULL, label TEXT NOT NULL, url TEXT NOT NULL, format TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')))`);
  await client.execute(`CREATE TABLE IF NOT EXISTS text_presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))`);
  ensured = true;
}
