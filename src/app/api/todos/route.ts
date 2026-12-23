import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { todos } from "@/lib/schema";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { getServerSession } from "@/lib/auth";
import { cleanTodo, MAX_BATCH, MAX_TODOS, type TodoInput } from "@/lib/todo-items";

const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });
const signedOut = () => fail("Unauthorized", 401);
const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

export async function GET() {
  const session = await getServerSession();
  if (!session) return signedOut();
  const rows = await db.select().from(todos).where(eq(todos.userId, session.userId))
    .orderBy(desc(todos.createdAt), desc(todos.id));
  return NextResponse.json(rows);
}

// { title?, url?, note? } adds one and returns it.
// { items: [...] } adds several (first item ends up on top) and returns them in
// that order. Items may carry done + createdAt, so an undo puts them back.
export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return signedOut();
  const body = await req.json().catch(() => null);
  const many = Array.isArray(body?.items);
  const input: unknown[] = many ? body.items : [body];
  if (input.length === 0 || input.length > MAX_BATCH) return fail(`Add up to ${MAX_BATCH} at a time.`);

  const clean: (TodoInput & { done: boolean; createdAt?: string })[] = [];
  for (const raw of input) {
    const item = cleanTodo(raw);
    if (typeof item === "string") return fail(item);
    const { done, createdAt } = raw as { done?: unknown; createdAt?: unknown };
    clean.push({
      ...item,
      done: done === true,
      ...(typeof createdAt === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(createdAt) ? { createdAt } : {}),
    });
  }

  const [{ n }] = await db.select({ n: count() }).from(todos).where(eq(todos.userId, session.userId));
  if (n + clean.length > MAX_TODOS) return fail(`Your list is full (${MAX_TODOS}). Clear some finished ones first.`, 409);

  const rows = await db.insert(todos)
    .values(clean.reverse().map((c) => ({ ...c, userId: session.userId })))
    .returning();
  rows.sort((a, b) => b.id - a.id);
  return NextResponse.json(many ? rows : rows[0]);
}

export async function PATCH(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return signedOut();
  const body = await req.json().catch(() => null);
  if (!isId(body?.id)) return fail("id is required");
  const mine = and(eq(todos.id, body.id), eq(todos.userId, session.userId));

  const [before] = await db.select().from(todos).where(mine);
  if (!before) return fail("That to-do no longer exists.", 404);
  let fields: Partial<TodoInput> = {};
  if ("title" in body || "url" in body || "note" in body) {
    const item = cleanTodo({ title: before.title, url: before.url, note: before.note, ...body });
    if (typeof item === "string") return fail(item);
    fields = item;
  }
  const [row] = await db.update(todos)
    .set({ ...fields, done: "done" in body ? body.done === true : before.done })
    .where(mine).returning();
  return row ? NextResponse.json(row) : fail("That to-do no longer exists.", 404);
}

// { id } or { ids: [...] }. Deleting something already gone is fine.
export async function DELETE(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return signedOut();
  const body = await req.json().catch(() => null);
  const ids: unknown[] = Array.isArray(body?.ids) ? body.ids : [body?.id];
  if (!ids.length || ids.length > MAX_TODOS || !ids.every(isId)) return fail("id is required");
  await db.delete(todos).where(and(inArray(todos.id, ids), eq(todos.userId, session.userId)));
  return NextResponse.json({ ok: true });
}
