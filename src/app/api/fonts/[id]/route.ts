import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { userFonts } from "@/lib/schema";
import { deleteStored } from "@/lib/storage";
import { ensureTypographyTables } from "@/lib/fonts";

// DELETE → remove one of the user's uploaded fonts (styles that used it fall
// back to their bundled font at render time).
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return NextResponse.json({ error: "Font not found" }, { status: 404 });
  await ensureTypographyTables();
  const [row] = await db.select().from(userFonts).where(and(eq(userFonts.id, id), eq(userFonts.userId, session.userId))).limit(1);
  if (!row) return NextResponse.json({ error: "Font not found" }, { status: 404 });
  await db.delete(userFonts).where(eq(userFonts.id, row.id));
  await deleteStored(row.url);
  return NextResponse.json({ ok: true });
}
