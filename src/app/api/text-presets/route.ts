import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { textPresets } from "@/lib/schema";
import { ensureTypographyTables } from "@/lib/fonts";
import { sanitizePresetData, type TextPreset } from "@/lib/text-presets";

const MAX_PRESETS = 60;

// GET → the user's saved text looks (built-ins live in lib/text-presets).
export async function GET() {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await ensureTypographyTables();
  const rows = await db.select().from(textPresets).where(eq(textPresets.userId, session.userId)).orderBy(desc(textPresets.createdAt));
  const presets: TextPreset[] = rows.map((r) => {
    let data: unknown = null;
    try { data = JSON.parse(r.data); } catch { /* corrupt row → defaults */ }
    return { id: String(r.id), name: r.name, builtin: false, data: sanitizePresetData(data) };
  });
  return NextResponse.json({ presets });
}

// POST { name, data } → the saved preset.
export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({})) as { name?: unknown; data?: unknown };
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
  if (!name) return NextResponse.json({ error: "Give the look a name." }, { status: 400 });
  const data = sanitizePresetData(body.data);

  await ensureTypographyTables();
  const mine = await db.select({ id: textPresets.id }).from(textPresets).where(eq(textPresets.userId, session.userId));
  if (mine.length >= MAX_PRESETS) {
    return NextResponse.json({ error: `You can save up to ${MAX_PRESETS} looks — delete one first.` }, { status: 400 });
  }
  const [row] = await db.insert(textPresets).values({ userId: session.userId, name, data: JSON.stringify(data) }).returning();
  const preset: TextPreset = { id: String(row.id), name: row.name, builtin: false, data };
  return NextResponse.json(preset, { status: 201 });
}
