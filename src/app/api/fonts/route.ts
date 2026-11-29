import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { userFonts } from "@/lib/schema";
import { storeBuffer } from "@/lib/storage";
import { readFontInfo } from "@/lib/font-file";
import { ensureTypographyTables } from "@/lib/fonts";
import { rateLimit } from "@/lib/rate-limit";

// Kept under the 4.5 MB function body cap on Vercel. Caption fonts are
// normally 20–500 KB; anything bigger is usually a CJK/multi-script family.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FONTS = 30;

// GET → the user's uploaded fonts.
export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await ensureTypographyTables();
  const rows = await db.select().from(userFonts).where(eq(userFonts.userId, session.userId)).orderBy(desc(userFonts.createdAt));
  return NextResponse.json({ fonts: rows.map((r) => ({ id: r.id, family: r.family, label: r.label, url: r.url, format: r.format })) });
}

// POST (raw body = the font file, ?name=<file name>) → the saved font.
export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const rl = await rateLimit(`font-upload:${session.userId}`, 20, 3600);
  if (!rl.allowed) return NextResponse.json({ error: "Too many uploads — try again later." }, { status: 429 });

  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) {
    return NextResponse.json({ error: "Font file too large (max 4 MB)." }, { status: 413 });
  }
  const buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length) return NextResponse.json({ error: "Empty file." }, { status: 400 });
  if (buf.length > MAX_BYTES) return NextResponse.json({ error: "Font file too large (max 4 MB)." }, { status: 413 });
  const info = readFontInfo(buf);
  if (!info) {
    return NextResponse.json({ error: "That isn't a font we can use. Upload a .ttf or .otf file (not .woff or a .ttc collection)." }, { status: 415 });
  }

  await ensureTypographyTables();
  const mine = await db.select({ id: userFonts.id }).from(userFonts).where(eq(userFonts.userId, session.userId));
  if (mine.length >= MAX_FONTS) {
    return NextResponse.json({ error: `You can keep up to ${MAX_FONTS} fonts — delete one first.` }, { status: 400 });
  }

  const fileName = (req.nextUrl.searchParams.get("name") ?? "").replace(/\.(ttf|otf)$/i, "").replace(/[_-]+/g, " ").trim();
  const label = (info.fullName || fileName || info.family).slice(0, 48);
  const url = await storeBuffer(buf, `font-${randomUUID()}.${info.format}`, info.format === "otf" ? "font/otf" : "font/ttf");
  const [row] = await db.insert(userFonts).values({
    userId: session.userId, family: info.family, label, url, format: info.format,
  }).returning();
  return NextResponse.json({ id: row.id, family: row.family, label: row.label, url: row.url, format: row.format }, { status: 201 });
}
