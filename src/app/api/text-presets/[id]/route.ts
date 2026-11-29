import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { textPresets } from "@/lib/schema";
import { ensureTypographyTables } from "@/lib/fonts";

// DELETE → remove one of the user's saved text looks.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  await ensureTypographyTables();
  const res = await db.delete(textPresets)
    .where(and(eq(textPresets.id, id), eq(textPresets.userId, session.userId))).returning({ id: textPresets.id });
  if (res.length === 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
