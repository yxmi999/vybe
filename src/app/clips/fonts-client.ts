"use client";
// Loads library / uploaded fonts into the page so the editor preview shows
// the same face the export burns in. Each font is registered once with the
// FontFace API under a private family name; text using it repaints by itself
// when the file arrives. Uploaded fonts are fetched by id from /api/fonts.
import { useEffect, useState } from "react";
import type { CustomFont } from "@/lib/clip-filters";

export type UserFont = { id: number; family: string; label: string; url: string; format: string };
export type LibraryFont = { id: string; family: string; category: string; weights: number[] };

const libUrl = (id: string, weight: number) =>
  `https://cdn.jsdelivr.net/fontsource/fonts/${id}@latest/latin-${weight}-normal.woff2`;

export const customFontFamily = (cf: CustomFont) =>
  cf.kind === "lib" ? `VybeLib-${cf.id}-${cf.weight}` : `VybeUser-${cf.id}`;

const registered = new Set<string>();

function register(name: string, url: string) {
  if (registered.has(name) || typeof document === "undefined" || typeof FontFace === "undefined") return;
  registered.add(name);
  const face = new FontFace(name, `url(${JSON.stringify(url)})`, { display: "swap" });
  document.fonts.add(face);
  face.load().catch(() => registered.delete(name));
}

/** Kick off loading a library font (by id + weight) for previews/cards. */
export function loadLibraryFont(id: string, weight: number) {
  register(`VybeLib-${id}-${weight}`, libUrl(id, weight));
}

// ── Uploaded fonts: one shared list for every picker on the page ──────────
let userFonts: UserFont[] | null = null;
let userFontsReq: Promise<UserFont[]> | null = null;
const subs = new Set<(f: UserFont[]) => void>();

function setUserFonts(list: UserFont[]) {
  userFonts = list;
  for (const f of list) register(`VybeUser-${f.id}`, f.url);
  subs.forEach((s) => s(list));
}

export function fetchUserFonts(force = false): Promise<UserFont[]> {
  if (userFonts && !force) return Promise.resolve(userFonts);
  if (!userFontsReq || force) {
    userFontsReq = fetch("/api/fonts")
      .then((r) => (r.ok ? r.json() : { fonts: [] }))
      .then((d: { fonts?: UserFont[] }) => { setUserFonts(d.fonts ?? []); return userFonts!; })
      .catch(() => [] as UserFont[])
      .finally(() => { userFontsReq = null; });
  }
  return userFontsReq;
}

export function useUserFonts(): [UserFont[], (list: UserFont[]) => void] {
  const [list, setList] = useState<UserFont[]>(userFonts ?? []);
  useEffect(() => {
    subs.add(setList);
    fetchUserFonts();
    return () => { subs.delete(setList); };
  }, []);
  return [list, setUserFonts];
}

/** Make sure a style's custom font is (being) loaded; returns its CSS family. */
export function ensureCustomFont(cf: CustomFont): string {
  const name = customFontFamily(cf);
  if (cf.kind === "lib") register(name, libUrl(cf.id, cf.weight));
  else if (!registered.has(name)) {
    const hit = userFonts?.find((f) => f.id === cf.id);
    if (hit) register(name, hit.url);
    else void fetchUserFonts();
  }
  return name;
}
