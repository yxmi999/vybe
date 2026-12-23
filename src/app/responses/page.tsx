"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, Check, CornerDownRight, ExternalLink, Loader2, MessageSquare, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import Pagination, { usePagination } from "@/components/Pagination";
import { MAX_COMMENT_AGE_HOURS, MAX_REPLIES_PER_DAY, parseDbTime, pickRule, pickVariant, POST_WINDOW_DAYS, renderReply, ruleWords, splitVariants, unusedRules } from "@/lib/auto-reply";
import { cn, parseJsonResponse, safeFetch } from "@/lib/utils";
import RuleForm, { BLANK, draftOf, PRESETS, type Draft } from "./RuleForm";
import { ago, at, inputCls, supported, type Account, type Reply, type Rule } from "./types";

type Message = { ok: boolean; text: string; notes?: string[] };
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const why = (e: unknown, fallback: string) => (e instanceof Error && e.message && !(e instanceof TypeError) ? e.message : fallback);

function Switch({ checked, busy, onChange, label }: { checked: boolean; busy: boolean; onChange: () => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} title={label} onClick={onChange} disabled={busy}
      className={cn("relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-50", checked ? "bg-violet-600" : "bg-white/[0.15]")}>
      <span className={cn("inline-block h-3.5 w-3.5 rounded-full bg-[#fff] shadow transition-transform", checked ? "translate-x-[18px]" : "translate-x-[3px]")} />
    </button>
  );
}

function whatItAnswers(raw: string | null) {
  const { include, exclude } = ruleWords(raw);
  const list = (w: string[]) => w.map((x) => `“${x}”`).join(", ");
  return <>{include.length ? <>Comments with {list(include)}</> : "Every comment"}{exclude.length > 0 && <span className="text-white/45">, except with {list(exclude.slice(0, 3))}{exclude.length > 3 && ` and ${exclude.length - 3} more`}</span>}</>;
}

function RuleRow({ rule: r, unused, onToggle, onEdit, onDelete }: { rule: Rule; unused: boolean; onToggle: () => Promise<void>; onEdit: () => void; onDelete: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => { setBusy(true); await fn(); setBusy(false); };
  const variants = splitVariants(r.responseTemplate);
  const off = r.account.isActive === false;
  return (
    <li className="px-4 sm:px-5 py-4 border-b border-white/[0.05] last:border-0">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex-shrink-0"><BrandIcon platform={r.account.platform} size={17} /></span>
        <div className={cn("min-w-0 flex-1", !r.isActive && "opacity-60")}>
          <p className="text-[13px] font-medium text-white/85 break-words">{whatItAnswers(r.triggerKeyword)}</p>
          <p className="text-[13px] text-white/60 mt-1 flex gap-1.5"><CornerDownRight size={13} className="mt-0.5 flex-shrink-0 text-white/30" /><span className="line-clamp-2 min-w-0 break-words">{variants[0]}{variants.length > 1 && <span className="text-white/40"> (+{plural(variants.length - 1, "version")})</span>}</span></p>
          <p className="text-[12px] text-white/40 mt-1.5">{at(r.account.username)} · {plural(r.repliesSent ?? 0, "reply", "replies")} sent{r.lastReplyAt && `, last ${ago(r.lastReplyAt)}`}{!r.isActive && " · off"}</p>
          {r.isActive && (off
            ? <p className="text-[12px] text-amber-200 mt-1.5">{at(r.account.username)} is paused or disconnected, so this rule isn&apos;t running. <Link href="/accounts" className="font-semibold underline">Open Accounts</Link></p>
            : unused ? <p className="text-[12px] text-amber-200 mt-1.5">Never gets a turn: another rule already answers every comment on this account.</p>
            : r.lastError && <p className="text-[12px] text-amber-200 mt-1.5">{r.lastError}</p>)}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <Switch label={r.isActive ? "Turn off this rule" : "Turn on this rule"} checked={r.isActive} busy={busy} onChange={() => void run(onToggle)} />
          <button type="button" onClick={onEdit} title="Edit" aria-label="Edit rule" className="p-1.5 ml-1 text-white/45 hover:text-white rounded-lg hover:bg-white/[0.07]"><Pencil size={14} /></button>
          <button type="button" onClick={() => setAsking(true)} title="Delete" aria-label="Delete rule" className="p-1.5 text-white/45 hover:text-rose-300 rounded-lg hover:bg-rose-500/10"><Trash2 size={14} /></button>
        </div>
      </div>
      {asking && (
        <div role="alertdialog" aria-label="Delete this rule?" className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-[13px] text-white/75">
          <span className="mr-auto">Delete this rule? Replies it already sent stay on {r.account.platform === "youtube" ? "YouTube" : "Instagram"}.</span>
          <button type="button" onClick={() => setAsking(false)} className="px-3 py-1.5 rounded-lg text-white/60 hover:text-white">Keep</button>
          <button type="button" disabled={busy} onClick={() => void run(onDelete)} className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-[#fff] font-semibold disabled:opacity-50">Delete</button>
        </div>
      )}
    </li>
  );
}

/** Which rule would answer a comment. Nothing is posted. */
function Tester({ rules }: { rules: Rule[] }) {
  const accounts = [...new Map(rules.map((r) => [r.accountId, r.account])).entries()];
  const [chosen, setChosen] = useState<number | null>(null);
  const [text, setText] = useState("");
  const accountId = accounts.some(([id]) => id === chosen) ? chosen! : accounts[0]?.[0];
  const rule = text.trim() ? pickRule(rules.filter((r) => r.isActive && r.accountId === accountId), text) : null;
  return (
    <section aria-label="Try a comment" className="bg-d12 border border-white/[0.06] rounded-2xl p-4 sm:p-5 mb-5">
      <h2 className="text-[15px] font-semibold text-white/85">Try a comment</h2>
      <p className="text-[12px] text-white/45 mt-0.5 mb-3">See what Vybe would reply. Nothing is posted.</p>
      <div className="flex flex-col sm:flex-row gap-2">
        {accounts.length > 1 && (
          <select className={cn(inputCls, "sm:w-52")} value={accountId} onChange={(e) => setChosen(Number(e.target.value))} aria-label="Account to try">
            {accounts.map(([id, a]) => <option key={id} value={id} className="bg-d12">{at(a.username)}</option>)}
          </select>
        )}
        <input className={inputCls} value={text} onChange={(e) => setText(e.target.value)} placeholder="where can I find this?" aria-label="Comment to try" />
      </div>
      {text.trim() && (
        <p role="status" className="mt-3 flex gap-2 text-[13px] text-white/75"><CornerDownRight size={14} className="mt-0.5 flex-shrink-0 text-white/35" />
          {rule ? <span className="min-w-0 break-words">{renderReply(pickVariant(rule.responseTemplate, text), { name: "@viewer" })}</span> : <span className="text-white/50">No reply for this comment.</span>}
        </p>
      )}
    </section>
  );
}

function replyUrl(r: Reply): string | null {
  if (r.platform === "youtube") return r.platformPostId ? `https://youtube.com/watch?v=${r.platformPostId}&lc=${r.commentId}` : null;
  return r.platform === "instagram" ? `https://instagram.com/${r.username.replace(/^@/, "")}/` : null;
}

function History({ replies }: { replies: Reply[] }) {
  const [failedOnly, setFailedOnly] = useState(false);
  const failed = replies.filter((r) => r.status !== "sent");
  const shown = failedOnly && failed.length ? failed : replies;
  const { pageItems, ...pager } = usePagination(shown, 15);
  if (!replies.length) return null;
  return (
    <section aria-label="Replies" className="bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden">
      <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.05] flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-white/85">Latest replies</h2>
        {failed.length > 0 && (
          <button type="button" aria-pressed={failedOnly} onClick={() => { setFailedOnly((v) => !v); pager.setPage(1); }}
            className={cn("px-2.5 py-1 rounded-lg text-[12px] font-medium", failedOnly ? "bg-white/[0.12] text-white/90" : "text-white/50 hover:bg-white/[0.06]")}>Not sent ({failed.length})</button>
        )}
      </div>
      <ul>
        {pageItems.map((r) => {
          const url = replyUrl(r);
          return (
            <li key={r.id} className="px-4 sm:px-5 py-3.5 border-b border-white/[0.05] last:border-0 text-[13px]">
              <div className="flex items-center gap-2 text-[12px] text-white/40">
                <BrandIcon platform={r.platform} size={12} />
                <span className="truncate min-w-0">{r.postTitle || at(r.username)}</span>
                <span className="ml-auto flex-shrink-0">{ago(r.createdAt)}</span>
                {url && <a href={url} target="_blank" rel="noopener noreferrer" aria-label="Open it on the platform" title={r.platform === "youtube" ? "Open the comment" : "Open the profile"} className="p-1 -m-1 text-white/40 hover:text-white"><ExternalLink size={12} /></a>}
              </div>
              <p className="text-white/70 mt-1 break-words"><span className="font-medium text-white/85">{r.commentAuthor ? at(r.commentAuthor) : "Someone"}</span> {r.commentText}</p>
              <p className={cn("mt-1 flex gap-1.5 break-words", r.status === "sent" ? "text-white/55" : "text-white/40")}><CornerDownRight size={13} className="flex-shrink-0 mt-0.5 text-white/30" /><span className="min-w-0">{r.replyText}</span></p>
              {r.status !== "sent" && (
                <p className="mt-1 text-[12px] text-amber-200">{r.status === "failed" ? `Not sent. ${r.error ?? ""}` : "Vybe was interrupted, so this one may not have gone out."} Vybe won&apos;t try again, so it can&apos;t reply twice.</p>
              )}
            </li>
          );
        })}
      </ul>
      <Pagination pager={pager} />
    </section>
  );
}

export default function ResponsesPage() {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [replies, setReplies] = useState<Reply[]>([]);
  const [today, setToday] = useState<Record<string, number>>({});
  const [form, setForm] = useState<{ editing: Rule | null; start: Draft; key: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const top = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const [a, r, h] = await Promise.all([
      safeFetch<Account[] | null>("/api/accounts", undefined, null),
      safeFetch<Rule[] | null>("/api/responses", undefined, null),
      safeFetch<{ items: Reply[]; today: Record<string, number> } | null>("/api/responses/activity", undefined, null),
    ]);
    if (a) setAccounts(a);
    if (r) setRules(r);
    if (h) { setReplies(h.items); setToday(h.today); }
    setState((s) => (a && r && h ? "ready" : s === "ready" ? s : "error"));
  }, []);
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [load]);

  const open = (editing: Rule | null, start: Draft) => {
    setMessage(null);
    setForm((f) => ({ editing, start, key: (f?.key ?? 0) + 1 }));
    top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  async function checkNow() {
    setChecking(true); setMessage(null);
    try {
      const res = await fetch("/api/auto-respond", { method: "POST" });
      const d = await parseJsonResponse(res) as { error?: string; replied: number; failed: number; errors: string[] };
      if (!res.ok) throw new Error(d.error);
      setMessage({
        ok: !d.failed && !d.errors.length, notes: d.errors,
        text: d.replied ? `Sent ${plural(d.replied, "reply", "replies")}.` : d.failed || d.errors.length ? "No replies were sent." : "No new comments to answer.",
      });
    } catch (e) {
      setMessage({ ok: false, text: why(e, "The check couldn't run. Check your connection and try again.") });
    }
    await load();
    setChecking(false);
  }

  async function change(r: Rule, method: "PATCH" | "DELETE", body: object, failed: string) {
    setMessage(null);
    try {
      const res = await fetch("/api/responses", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: r.id, ...body }) });
      const d = await parseJsonResponse(res);
      if (!res.ok) throw new Error(d.error);
      if (method === "DELETE" && form?.editing?.id === r.id) setForm(null);
    } catch (e) {
      setMessage({ ok: false, text: why(e, failed) });
    }
    await load();
  }

  const active = rules.filter((r) => r.isActive);
  const running = active.filter((r) => r.account.isActive !== false);
  const unused = new Set([...new Set(active.map((r) => r.accountId))].flatMap((id) => [...unusedRules(active.filter((r) => r.accountId === id))]));
  const lastChecked = Math.max(0, ...running.map((r) => parseDbTime(r.lastCheckedAt)));
  const sentToday = Object.values(today).reduce((s, n) => s + n, 0);
  const full = accounts.filter((a) => (today[a.id] ?? 0) >= MAX_REPLIES_PER_DAY);
  const broken = accounts.filter((a) => a.needsReconnect && running.some((r) => r.accountId === a.id));
  const canStart = accounts.some((a) => supported(a.platform));

  return (
    <div className="min-h-full bg-d0a text-white">
      <div ref={top} className="max-w-4xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <PageHeader eyebrow="Auto-Respond" title="Reply on autopilot"
          description={running.length
            ? <>{plural(running.length, "rule")} on · {plural(sentToday, "reply", "replies")} in 24 hours{lastChecked > 0 && ` · checked ${ago(new Date(lastChecked).toISOString())}`}</>
            : "Answers new comments on your YouTube and Instagram posts for you."}
          actions={state === "ready" && rules.length > 0 && !form && <>
            <button type="button" onClick={checkNow} disabled={checking || !running.length} title="Looks for new comments and replies to them"
              className="flex items-center gap-2 px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.09] border border-white/[0.08] text-white/70 rounded-lg text-sm font-medium disabled:opacity-40">
              {checking ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} <span className="hidden sm:inline">{checking ? "Checking…" : "Check now"}</span>
            </button>
            <button type="button" onClick={() => open(null, BLANK)} className="flex items-center gap-2 px-3.5 py-2 bg-violet-600 hover:bg-violet-500 text-[#fff] rounded-lg text-sm font-semibold"><Plus size={14} /> New rule</button>
          </>} />

        <div className="space-y-3 mb-5 empty:hidden">
          {message && (
            <div role={message.ok ? "status" : "alert"} className={cn("flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px]", message.ok ? "border-emerald-500/25 bg-emerald-500/[0.08] text-emerald-100" : "border-amber-500/25 bg-amber-500/[0.08] text-amber-100")}>
              {message.ok ? <Check size={15} className="mt-0.5 flex-shrink-0" /> : <AlertCircle size={15} className="mt-0.5 flex-shrink-0" />}
              <div className="min-w-0 flex-1 break-words"><p className="font-medium">{message.text}</p>{message.notes?.map((n) => <p key={n} className="opacity-85 mt-0.5">{n}</p>)}</div>
              <button type="button" onClick={() => setMessage(null)} aria-label="Dismiss" className="p-0.5 opacity-60 hover:opacity-100"><X size={14} /></button>
            </div>
          )}
          {broken.map((a) => (
            <div key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-4 py-3 text-[13px] text-amber-100">
              <BrandIcon platform={a.platform} size={15} /><span className="flex-1 min-w-[180px]">{at(a.username)} lost its connection, so its comments aren&apos;t being answered.</span>
              <Link href="/accounts" className="px-3 py-1.5 rounded-lg bg-white/[0.1] hover:bg-white/[0.16] font-semibold">Reconnect</Link>
            </div>
          ))}
          {full.map((a) => <p key={a.id} className="rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-[13px] text-white/70">{at(a.username)} reached {MAX_REPLIES_PER_DAY} replies in 24 hours. Replies continue as soon as there&apos;s room.</p>)}
        </div>

        {state === "loading" ? (
          <div aria-label="Loading" className="space-y-4 animate-pulse"><div className="h-28 rounded-2xl bg-white/[0.04]" /><div className="h-56 rounded-2xl bg-white/[0.04]" /></div>
        ) : state === "error" ? (
          <div role="alert" className="bg-d12 border border-white/[0.06] rounded-2xl px-6 py-14 text-center">
            <AlertCircle size={24} className="mx-auto text-amber-300 mb-3" />
            <p className="text-sm text-white/65">Your rules couldn&apos;t be loaded. They&apos;re still saved and still running.</p>
            <button type="button" onClick={() => { setState("loading"); void load(); }} className="mt-4 px-4 py-2 rounded-lg border border-white/10 bg-white/[0.06] hover:bg-white/[0.1] text-[13px] font-semibold">Try again</button>
          </div>
        ) : (
          <>
            {form && (
              <RuleForm key={form.key} accounts={accounts} editing={form.editing} start={form.start} onCancel={() => setForm(null)}
                onSaved={() => { setMessage({ ok: true, text: form.editing ? "Changes saved." : "The rule is on. New comments get a reply on the next check." }); setForm(null); void load(); }} />
            )}

            {rules.length === 0 ? !form && (
              <section className="bg-d12 border border-white/[0.06] rounded-2xl px-4 sm:px-6 py-8">
                <MessageSquare size={26} className="mx-auto text-white/20 mb-3" />
                <h2 className="text-center text-[15px] font-semibold text-white/80">{canStart ? "Start with one of these" : "Connect YouTube or Instagram first"}</h2>
                <p className="text-center text-[13px] text-white/45 mt-1 mb-5">{canStart ? "You can change everything before it's turned on." : "Vybe answers comments on the posts it published there."}</p>
                {canStart ? (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {PRESETS.map((p) => (
                      <button key={p.name} type="button" onClick={() => open(null, p.draft)} className="flex flex-col justify-start text-left rounded-xl border border-white/[0.09] hover:border-violet-500/50 bg-white/[0.02] p-4">
                        <span className="block text-[13px] font-semibold text-white/85">{p.name}</span><span className="block text-[12px] text-white/45 mt-0.5">{p.about}</span>
                        <span className="block text-[12px] text-white/60 mt-3 break-words">“{renderReply(p.draft.variants[0], { name: "sarah" })}”</span>
                      </button>
                    ))}
                    <button type="button" onClick={() => open(null, BLANK)} className="sm:col-span-3 text-[13px] font-medium text-violet-300 hover:text-violet-200 py-1">Write your own</button>
                  </div>
                ) : <p className="text-center"><Link href="/accounts" className="inline-block px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-[13px] font-semibold text-[#fff]">Open Accounts</Link></p>}
              </section>
            ) : (
              <>
                <section aria-label="Rules" className="bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden mb-5">
                  <ul>
                    {rules.map((r) => (
                      <RuleRow key={r.id} rule={r} unused={unused.has(r.id)} onEdit={() => open(r, draftOf(r))}
                        onToggle={() => change(r, "PATCH", { isActive: !r.isActive }, `The rule is still ${r.isActive ? "on" : "off"}. Check your connection and try again.`)}
                        onDelete={() => change(r, "DELETE", {}, "The rule wasn't deleted. Check your connection and try again.")} />
                    ))}
                  </ul>
                </section>
                {active.length > 0 && <Tester rules={active} />}
              </>
            )}
            <History replies={replies} />

            <details className="mt-5 text-[13px] text-white/50">
              <summary className="cursor-pointer text-white/60 hover:text-white/80 w-fit">How replies work</summary>
              <ul className="mt-2 space-y-1 list-disc pl-5 leading-relaxed">
                <li>Vybe checks for new comments by itself, on posts it published in the last {POST_WINDOW_DAYS} days.</li>
                <li>Each comment gets one reply at most, and each person one per video.</li>
                <li>If a comment has one of a rule&apos;s “stay silent” words, nobody answers it.</li>
                <li>Rules with words go first. A rule for every comment answers the rest.</li>
                <li>Your own comments, threads you already answered, and comments older than {MAX_COMMENT_AGE_HOURS} hours are skipped.</li>
                <li>Each account sends up to {MAX_REPLIES_PER_DAY} replies in 24 hours, so platforms don&apos;t flag it as spam.</li>
              </ul>
            </details>
          </>
        )}
      </div>
    </div>
  );
}
