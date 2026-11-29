import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { fontCatalog, FEATURED_FONTS, type LibraryFont } from "@/lib/fonts";

const CATEGORIES = ["sans-serif", "serif", "display", "handwriting", "monospace"];

// GET ?q=&category=&limit= → { fonts, total }. No query = the featured
// caption-friendly fonts first, then the rest of the category alphabetically.
export async function GET(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const q = (req.nextUrl.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 60);
  const category = req.nextUrl.searchParams.get("category") ?? "";
  const limit = Math.max(1, Math.min(120, Number(req.nextUrl.searchParams.get("limit")) || 60));

  let all: LibraryFont[];
  try {
    all = await fontCatalog();
  } catch {
    return NextResponse.json({ error: "The font library is unreachable right now — try again in a minute." }, { status: 502 });
  }
  let list = CATEGORIES.includes(category) ? all.filter((f) => f.category === category) : all;
  if (q) {
    // Prefix matches first, then anywhere in the name.
    const starts = list.filter((f) => f.family.toLowerCase().startsWith(q));
    const contains = list.filter((f) => !f.family.toLowerCase().startsWith(q) && f.family.toLowerCase().includes(q));
    list = [...starts, ...contains];
  } else {
    const rank = new Map(FEATURED_FONTS.map((id, i) => [id, i]));
    list = [...list].sort((a, b) => (rank.get(a.id) ?? 1e4) - (rank.get(b.id) ?? 1e4) || a.family.localeCompare(b.family));
  }
  return NextResponse.json(
    { fonts: list.slice(0, limit), total: list.length },
    { headers: { "Cache-Control": "private, max-age=3600" } },
  );
}
