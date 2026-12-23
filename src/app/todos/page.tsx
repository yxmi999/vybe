"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, Check, ChevronRight, Circle, ExternalLink, Film, Link as LinkIcon, ListTodo, Loader2, Pencil, Plus, Trash2, Wand2 } from "lucide-react";
import { BrandIcon, BRANDS } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import Pagination, { usePagination } from "@/components/Pagination";
import { cleanUrl, describeLink, LIMITS, MAX_BATCH, parseLines } from "@/lib/todo-items";
import { cn, parseJsonResponse } from "@/lib/utils";

type Todo = { id: number; title: string | null; url: string | null; note: string | null; done: boolean; createdAt: string | null };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const inputCls = "w-full bg-black/30 border border-white/[0.08] rounded-lg px-3 py-2 text-sm text-white/85 placeholder:text-white/30 outline-none focus:border-violet-500/50";
const byNewest = (a: Todo, b: Todo) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.id - a.id;

async function api(method: string, body?: unknown) {
  let res: Response;
  try {
    res = await fetch("/api/todos", body === undefined ? undefined : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("You seem to be offline.");
  }
  const data = await parseJsonResponse(res);
  if (!res.ok) throw new Error(data?.error ?? "Something went wrong. Try again.");
  return data;
}
const message = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Try again.");

export default function TodosPage() {
  const [todos, setTodos] = useState<Todo[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);
  const [removed, setRemoved] = useState<Todo[] | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(() => api("GET")
    .then((rows) => { setTodos(rows); setLoadError(""); })
    .catch((e) => setLoadError(message(e))), []);
  useEffect(() => {
    void load();
    return () => { if (undoTimer.current) clearTimeout(undoTimer.current); };
  }, [load]);

  const pending = useMemo(() => (todos ?? []).filter((t) => !t.done), [todos]);
  const done = useMemo(() => (todos ?? []).filter((t) => t.done), [todos]);

  // What pressing Add would save, minus links already waiting on the list.
  const lines = useMemo(() => parseLines(text), [text]);
  const waiting = useMemo(() => new Set(pending.flatMap((t) => (t.url ? [cleanUrl(t.url)] : []))), [pending]);
  const fresh = lines.filter((l, i) => !l.url || (!waiting.has(l.url) && lines.findIndex((x) => x.url === l.url) === i));
  const repeats = lines.length - fresh.length;

  async function add() {
    if (adding || !fresh.length) return;
    if (fresh.length > MAX_BATCH) { setError(`Add up to ${MAX_BATCH} at a time.`); return; }
    setAdding(true); setError("");
    try {
      const rows: Todo[] = await api("POST", { items: fresh });
      setTodos((prev) => [...rows, ...(prev ?? [])]);
      setText("");
    } catch (e) { setError(message(e)); }
    setAdding(false);
  }

  async function toggle(t: Todo) {
    setError("");
    const set = (value: boolean) => setTodos((prev) => prev?.map((x) => (x.id === t.id ? { ...x, done: value } : x)) ?? prev);
    set(!t.done);
    try { await api("PATCH", { id: t.id, done: !t.done }); } catch (e) { set(t.done); setError(message(e)); }
  }

  async function save(t: Todo, main: string, note: string) {
    const url = cleanUrl(main);
    const row: Todo = await api("PATCH", { id: t.id, note, url: url ?? "", title: url ? (t.url ? t.title ?? "" : "") : main });
    setTodos((prev) => prev?.map((x) => (x.id === t.id ? row : x)) ?? prev);
  }

  async function remove(rows: Todo[]) {
    setError("");
    const ids = new Set(rows.map((r) => r.id));
    setTodos((prev) => prev?.filter((x) => !ids.has(x.id)) ?? prev);
    try {
      await api("DELETE", { ids: [...ids] });
      setRemoved(rows);
      if (undoTimer.current) clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setRemoved(null), 10_000);
    } catch (e) {
      setTodos((prev) => [...(prev ?? []), ...rows].sort(byNewest));
      setError(message(e));
    }
  }

  async function undo() {
    if (!removed) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setRestoring(true); setError("");
    try {
      const back: Todo[] = [];
      for (let i = 0; i < removed.length; i += MAX_BATCH) back.push(...await api("POST", { items: removed.slice(i, i + MAX_BATCH) }));
      setTodos((prev) => [...(prev ?? []), ...back].sort(byNewest));
      setRemoved(null);
    } catch (e) { setError(message(e)); }
    setRestoring(false);
  }

  const rowProps = { onToggle: toggle, onRemove: (t: Todo) => remove([t]), onSave: save };

  return (
    <div className="min-h-full bg-d0a text-white">
      <div className="max-w-2xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <PageHeader
          eyebrow="To-Do"
          title="Your queue"
          description={todos?.length ? `${pending.length} to do${done.length ? ` · ${done.length} done` : ""}` : "Save clips and ideas now, edit them later."}
        />

        <form onSubmit={(e) => { e.preventDefault(); void add(); }} className="mb-5">
          <div className="flex items-end gap-2 rounded-2xl border border-white/[0.08] bg-d12 p-2.5 focus-within:border-violet-500/40">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void add(); } }}
              rows={Math.min(8, Math.max(1, text.split("\n").length))}
              aria-label="Add to your queue"
              placeholder="Paste clip links, or type a task"
              className="flex-1 min-w-0 resize-none bg-transparent px-1.5 py-2 text-base sm:text-sm text-white/85 placeholder:text-white/35 outline-none"
            />
            <button type="submit" disabled={adding || !fresh.length}
              className="h-9 px-4 flex items-center gap-1.5 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-[#fff] rounded-lg text-sm font-semibold flex-shrink-0">
              {adding ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} {fresh.length > 1 ? `Add ${fresh.length}` : "Add"}
            </button>
          </div>
          <p className="mt-2 px-1 text-[12px] text-white/45" role="status">
            {repeats > 0 ? `${repeats === 1 ? "One link is" : `${repeats} links are`} already on your list.`
              : lines.length === 1 && lines[0].url && lines[0].note ? `Note: ${lines[0].note}`
              : "One per line. Words next to a link become its note."}
          </p>
        </form>

        {error && (
          <p role="alert" className="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-[13px] text-rose-200">
            <AlertCircle size={15} className="mt-0.5 flex-shrink-0" /> {error}
          </p>
        )}

        {!todos ? (
          loadError ? (
            <div role="alert" className="rounded-2xl border border-white/[0.07] py-12 px-4 text-center">
              <p className="text-sm text-white/75 mb-3">Couldn&apos;t load your list. {loadError}</p>
              <button type="button" onClick={() => { setLoadError(""); void load(); }} className="px-3.5 py-2 rounded-lg bg-white/[0.08] hover:bg-white/[0.12] text-sm font-medium text-white/85">Try again</button>
            </div>
          ) : <div className="flex justify-center py-16" role="status" aria-label="Loading"><Loader2 size={20} className="animate-spin text-white/30" /></div>
        ) : todos.length === 0 ? (
          <div className="text-center py-14">
            <ListTodo size={26} className="mx-auto mb-3 text-white/25" />
            <p className="text-white/75 font-medium text-sm mb-1">Nothing here yet</p>
            <p className="text-white/45 text-[13px]">Spot a good clip while you&apos;re away from your desk? Paste its link here.</p>
          </div>
        ) : (
          <div className="space-y-5">
            {pending.length ? <TodoList rows={pending} label="To do" {...rowProps} />
              : <p className="py-8 text-center text-sm text-white/55">All done.</p>}
            {done.length > 0 && (
              <section>
                <div className="flex items-center justify-between px-1 mb-2">
                  <button type="button" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}
                    className="flex items-center gap-1 text-[13px] font-medium text-white/55 hover:text-white/85">
                    <ChevronRight size={14} className={cn("transition-transform", showDone && "rotate-90")} /> Done ({done.length})
                  </button>
                  <button type="button" onClick={() => void remove(done)} className="text-[13px] text-white/50 hover:text-rose-300">Clear done</button>
                </div>
                {showDone && <TodoList rows={done} label="Done" {...rowProps} />}
              </section>
            )}
          </div>
        )}
      </div>

      {removed && (
        <div role="status" className="fixed inset-x-4 bottom-5 z-40 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-4 rounded-xl border border-white/[0.12] bg-d16 px-4 py-2.5 text-[13px] text-white/80 shadow-xl">
          Deleted {plural(removed.length, "item")}
          <button type="button" onClick={undo} disabled={restoring} className="font-semibold text-violet-300 hover:text-violet-200 disabled:opacity-50">{restoring ? "Restoring…" : "Undo"}</button>
        </div>
      )}
    </div>
  );
}

type RowProps = { onToggle: (t: Todo) => void; onRemove: (t: Todo) => void; onSave: (t: Todo, main: string, note: string) => Promise<void> };

function TodoList({ rows, label, ...rest }: { rows: Todo[]; label: string } & RowProps) {
  const { pageItems, ...pager } = usePagination(rows, 15);
  return (
    <div className="bg-d12 border border-white/[0.07] rounded-2xl overflow-hidden">
      <ul aria-label={label}>{pageItems.map((t) => <Row key={t.id} t={t} {...rest} />)}</ul>
      <Pagination pager={pager} />
    </div>
  );
}

const actionCls = "flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[12px] font-semibold text-violet-200 bg-violet-600/15 border border-violet-500/25 hover:bg-violet-600/25";
const iconCls = "p-2 rounded-lg text-white/45 hover:text-white hover:bg-white/[0.07]";

function Row({ t, onToggle, onRemove, onSave }: { t: Todo } & RowProps) {
  const [editing, setEditing] = useState(false);
  // Rows saved before links were checked can hold one that isn't safe to open.
  const url = t.url ? cleanUrl(t.url) : null;
  const link = url ? describeLink(url) : null;
  const name = t.title || link?.label || t.url || t.note || "Untitled";

  if (editing) return <li className="border-b border-white/[0.05] last:border-0 p-4"><EditRow t={t} onSave={onSave} onClose={() => setEditing(false)} /></li>;
  return (
    <li className="flex items-start gap-2 pl-2 pr-3 py-2.5 border-b border-white/[0.05] last:border-0">
      <button type="button" role="checkbox" aria-checked={t.done} aria-label={`Done: ${name}`} onClick={() => onToggle(t)} className="p-2 flex-shrink-0 rounded-lg text-white/40 hover:text-violet-300">
        {t.done ? <Check size={18} className="text-emerald-400" /> : <Circle size={18} />}
      </button>
      <div className="flex-1 min-w-0 sm:flex sm:items-start sm:gap-3">
        <div className="flex-1 min-w-0 py-1.5">
          <p className={cn("text-sm font-medium break-words [overflow-wrap:anywhere]", t.done ? "text-white/40 line-through" : "text-white/85")}>
            {url ? (
              <a href={url} target="_blank" rel="noopener noreferrer" className="hover:underline">
                <span className="inline-block align-[-2px] mr-1.5">{BrandMark(link!.site)}</span>{name}
              </a>
            ) : name}
          </p>
          {t.note && t.note !== name && <p className={cn("mt-0.5 text-[13px] break-words [overflow-wrap:anywhere]", t.done ? "text-white/30" : "text-white/55")}>{t.note}</p>}
        </div>
        <div className="flex items-center gap-0.5 flex-shrink-0 mt-1 sm:mt-0">
          {!t.done && link?.kind === "clip" && <Link href={`/clips?url=${encodeURIComponent(url!)}`} className={cn(actionCls, "mr-1")}><Film size={13} /> Edit clip</Link>}
          {!t.done && link?.kind === "stream" && <Link href="/auto-clipper" title="Full streams are cut in the Auto-Clipper" className={cn(actionCls, "mr-1")}><Wand2 size={13} /> Auto-Clipper</Link>}
          {!t.done && link?.kind === "other" && <a href={url!} target="_blank" rel="noopener noreferrer" aria-label="Open link" title="Open link" className={iconCls}><ExternalLink size={14} /></a>}
          <button type="button" onClick={() => setEditing(true)} aria-label={`Edit: ${name}`} title="Edit" className={iconCls}><Pencil size={14} /></button>
          <button type="button" onClick={() => onRemove(t)} aria-label={`Delete: ${name}`} title="Delete" className={cn(iconCls, "hover:text-rose-300 hover:bg-rose-500/10")}><Trash2 size={14} /></button>
        </div>
      </div>
    </li>
  );
}

function BrandMark(site: string) {
  return BRANDS[site.toLowerCase()] ? <BrandIcon platform={site.toLowerCase()} size={13} /> : <LinkIcon size={12} className="text-white/45" />;
}

function EditRow({ t, onSave, onClose }: { t: Todo; onSave: RowProps["onSave"]; onClose: () => void }) {
  const [main, setMain] = useState(t.url ?? t.title ?? "");
  const [note, setNote] = useState(t.note ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true); setError("");
    try { await onSave(t, main.trim(), note.trim()); onClose(); } catch (err) { setError(message(err)); setSaving(false); }
  }
  return (
    <form onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape") onClose(); }} className="space-y-2" aria-label="Edit item">
      <input autoFocus value={main} onChange={(e) => setMain(e.target.value)} maxLength={t.url ? LIMITS.url : LIMITS.title} aria-label="Link or task" placeholder="Link or task" className={inputCls} />
      <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={LIMITS.note} aria-label="Note" placeholder="Note (optional)" className={inputCls} />
      {error && <p role="alert" className="text-[12px] text-rose-300">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={saving || (!main.trim() && !note.trim())} className="h-8 px-3.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-[#fff] text-[13px] font-semibold disabled:opacity-40">{saving ? "Saving…" : "Save"}</button>
        <button type="button" onClick={onClose} className="h-8 px-3 rounded-lg text-[13px] text-white/60 hover:text-white">Cancel</button>
      </div>
    </form>
  );
}
