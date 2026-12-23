"use client";
import { useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, CornerDownRight, Loader2, Plus, X } from "lucide-react";
import EmojiPicker, { insertEmoji } from "@/components/EmojiPicker";
import { joinVariants, MAX_TEMPLATE_LENGTH, parseKeywords, renderReply, ruleWords, splitVariants } from "@/lib/auto-reply";
import { PLATFORM_LABEL } from "@/lib/post-targets";
import { cn, parseJsonResponse } from "@/lib/utils";
import { at, inputCls, supported, type Account, type Rule } from "./types";

export type Draft = { every: boolean; include: string[]; exclude: string[]; variants: string[] };

/** Words that usually mean a comment deserves a real answer. */
const COMPLAINTS = ["scam", "fake", "stolen", "refund", "trash", "hate", "worst", "cringe"];

export const PRESETS: { name: string; about: string; draft: Draft }[] = [
  { name: "Thank everyone", about: "A short thank-you on every comment", draft: { every: true, include: [], exclude: COMPLAINTS,
    variants: ["Thanks for watching {name}! 🙌", "Appreciate you {name} ❤️", "Glad you're here {name}, more coming soon 🔥"] } },
  { name: "Point to your link", about: "When someone asks where to find something", draft: { every: false, include: ["link", "where", "how do i", "website"], exclude: [],
    variants: ["Hey {name}, the link is in the bio 👆", "It's in the bio {name}!"] } },
  { name: "Answer a question", about: "One answer for a question you get a lot", draft: { every: false, include: ["when", "schedule", "what time"], exclude: [],
    variants: ["Hey {name}, I stream every weekday at 8pm!"] } },
];
export const BLANK: Draft = { every: true, include: [], exclude: [], variants: [""] };

export const draftOf = (r: Rule): Draft => {
  const { include, exclude } = ruleWords(r.triggerKeyword);
  const variants = splitVariants(r.responseTemplate);
  return { every: include.length === 0, include, exclude, variants: variants.length ? variants : [""] };
};

function Words({ id, value, onChange, placeholder }: { id: string; value: string[]; onChange: (v: string[]) => void; placeholder: string }) {
  const [text, setText] = useState("");
  const commit = (raw: string) => {
    onChange(parseKeywords([...value, ...raw.split(",").map((w) => w.trim().replace(/^-+\s*/, ""))].join(",")).slice(0, 20));
    setText("");
  };
  return (
    <div className={cn(inputCls, "flex flex-wrap items-center gap-1.5 py-1.5 focus-within:border-violet-500/60")}>
      {value.map((k) => (
        <span key={k} className="inline-flex items-center gap-1 text-[12px] bg-white/[0.08] text-white/80 pl-2 pr-1 py-0.5 rounded-md">
          {k}
          <button type="button" onClick={() => onChange(value.filter((x) => x !== k))} aria-label={`Remove ${k}`} className="p-0.5 rounded text-white/45 hover:text-white hover:bg-white/10"><X size={11} /></button>
        </span>
      ))}
      <input id={id} value={text} maxLength={60}
        onChange={(e) => (e.target.value.includes(",") ? commit(e.target.value) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(text); }
          if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => text.trim() && commit(text)}
        placeholder={value.length ? "Add another" : placeholder}
        className="flex-1 min-w-[120px] bg-transparent outline-none text-sm placeholder:text-white/30" />
    </div>
  );
}

const legend = "text-[13px] font-medium text-white/70";

export default function RuleForm({ accounts, editing, start, onCancel, onSaved }: {
  accounts: Account[]; editing: Rule | null; start: Draft; onCancel: () => void; onSaved: (rule: Rule) => void;
}) {
  const usable = accounts.filter((a) => supported(a.platform));
  const [accountId, setAccountId] = useState(editing ? String(editing.accountId) : usable.length === 1 ? String(usable[0].id) : "");
  const [d, setD] = useState<Draft>(start);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [focused, setFocused] = useState(0);
  const refs = useRef<(HTMLTextAreaElement | null)[]>([]);

  const setVariant = (i: number, v: string) => setD((f) => ({ ...f, variants: f.variants.map((x, j) => (j === i ? v : x)) }));
  const insert = (token: string) => insertEmoji(refs.current[focused] ?? null, d.variants[focused] ?? "", token, (v) => setVariant(focused, v));
  const written = d.variants.filter((v) => v.trim());
  const platform = editing?.account.platform ?? accounts.find((a) => String(a.id) === accountId)?.platform;
  const hasLink = written.some((v) => /https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|gg|tv|co|me|link)\b/i.test(v));

  async function save() {
    setError("");
    if (!accountId) { setError("Pick an account."); return; }
    if (!d.every && !d.include.length) { setError("Add at least one word, or choose every comment."); return; }
    if (!written.length) { setError("Write at least one reply."); return; }
    setSaving(true);
    try {
      const words = [...(d.every ? [] : d.include), ...d.exclude.map((w) => `-${w}`)].join(", ");
      const body = { triggerKeyword: words, responseTemplate: joinVariants(d.variants) };
      const res = await fetch("/api/responses", {
        method: editing ? "PATCH" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(editing ? { id: editing.id, ...body } : { ...body, accountId: Number(accountId) }),
      });
      const row = await parseJsonResponse(res);
      if (!res.ok) throw new Error(row.error);
      onSaved(editing ? { ...editing, triggerKeyword: row.triggerKeyword, responseTemplate: row.responseTemplate } : row);
    } catch (e) {
      setError(e instanceof Error && e.message && !(e instanceof TypeError) ? e.message : "The rule couldn't be saved. Check your connection and try again.");
      setSaving(false);
    }
  }

  return (
    <section aria-label={editing ? "Edit rule" : "New rule"} className="mb-6 bg-d12 border border-violet-500/30 rounded-2xl p-4 sm:p-5 space-y-5">
      <h2 className="text-[15px] font-semibold text-white/85">{editing ? `Edit rule for ${at(editing.account.username)}` : "New rule"}</h2>

      {!editing && (usable.length === 0 ? (
        <p className="text-[13px] text-amber-200">Replies work on YouTube and Instagram. <Link href="/accounts" className="font-semibold underline">Connect one first</Link>.</p>
      ) : (
        <div>
          <label className={legend} htmlFor="rule-account">Account</label>
          <select id="rule-account" className={cn(inputCls, "mt-1.5")} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="" className="bg-d12">Choose an account</option>
            {usable.map((a) => <option key={a.id} value={a.id} className="bg-d12">{at(a.username)} on {PLATFORM_LABEL[a.platform]}</option>)}
          </select>
        </div>
      ))}

      <fieldset className="space-y-2.5">
        <legend className={legend}>Reply to</legend>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {([[true, "Every comment"], [false, "Only comments with certain words"]] as const).map(([every, text]) => (
            <label key={text} className={cn("flex items-center gap-2.5 px-3 py-2.5 rounded-lg border text-[13px] cursor-pointer", d.every === every ? "border-violet-500/50 bg-violet-500/10 text-white/90" : "border-white/[0.09] text-white/60 hover:border-white/20")}>
              <input type="radio" name="rule-when" checked={d.every === every} onChange={() => setD((f) => ({ ...f, every }))} className="accent-violet-500" /> {text}
            </label>
          ))}
        </div>
        {!d.every && <div><label htmlFor="rule-include" className="sr-only">Words to answer</label><Words id="rule-include" value={d.include} onChange={(include) => setD((f) => ({ ...f, include }))} placeholder="link, price, where… press Enter after each" /></div>}
      </fieldset>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <label className={legend} htmlFor="rule-exclude">Stay silent if the comment has</label>
          {COMPLAINTS.some((w) => !d.exclude.includes(w)) && (
            <button type="button" onClick={() => setD((f) => ({ ...f, exclude: [...new Set([...f.exclude, ...COMPLAINTS])].slice(0, 20) }))} className="text-[12px] font-medium text-violet-300 hover:text-violet-200">Add common complaint words</button>
          )}
        </div>
        <div className="mt-1.5"><Words id="rule-exclude" value={d.exclude} onChange={(exclude) => setD((f) => ({ ...f, exclude }))} placeholder="scam, refund… so you can answer those yourself" /></div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className={legend}>{d.variants.length > 1 ? "Replies (one is picked for each comment)" : "Reply"}</span>
          <span className="flex items-center gap-1.5">
            <button type="button" onClick={() => insert("{name}")} title="Adds the commenter's name" className="text-[12px] px-2 py-1 rounded-md bg-white/[0.05] border border-white/[0.09] text-white/70 hover:bg-white/[0.1]">Add name</button>
            <EmojiPicker direction="down" onSelect={insert} />
          </span>
        </div>
        {d.variants.map((v, i) => (
          <div key={i} className="relative">
            <textarea ref={(el) => { refs.current[i] = el; }} rows={2} maxLength={MAX_TEMPLATE_LENGTH} value={v}
              onFocus={() => setFocused(i)} onChange={(e) => setVariant(i, e.target.value)} aria-label={`Reply ${i + 1}`}
              placeholder={i === 0 ? "Thanks {name}! Glad you liked it 🙌" : "Another way to say it"} className={cn(inputCls, "resize-none pr-9 block")} />
            {d.variants.length > 1 && (
              <button type="button" aria-label={`Remove reply ${i + 1}`} onClick={() => { setFocused(0); setD((f) => ({ ...f, variants: f.variants.filter((_, j) => j !== i) })); }}
                className="absolute right-2 top-2 p-1 rounded text-white/35 hover:text-white hover:bg-white/10"><X size={13} /></button>
            )}
            {v.length > MAX_TEMPLATE_LENGTH * 0.8 && <span className="absolute right-2 bottom-1.5 text-[11px] text-amber-300 tabular-nums">{MAX_TEMPLATE_LENGTH - v.length} left</span>}
          </div>
        ))}
        {d.variants.length < 10 && (
          <button type="button" onClick={() => setD((f) => ({ ...f, variants: [...f.variants, ""] }))} className="flex items-center gap-1.5 text-[13px] text-violet-300 hover:text-violet-200"><Plus size={13} /> Add another version</button>
        )}
        {written.length === 1 && d.every && <p className="text-[12px] text-white/45">Add two or three versions. The same text under every comment looks like spam, to people and to {platform ? PLATFORM_LABEL[platform] : "the platform"}.</p>}
        {hasLink && <p className="text-[12px] text-amber-200/90">{platform === "instagram" ? "Links in Instagram comments can't be tapped, and can get replies hidden." : "YouTube often hides replies with links as spam."} “Link in bio” or a pinned comment works better.</p>}
        {written[0] && (
          <p className="flex items-start gap-2 text-[13px] text-white/60"><CornerDownRight size={13} className="text-white/30 mt-0.5 flex-shrink-0" /><span><span className="text-white/40">To @sarah: </span>{renderReply(written[0], { name: "@sarah" })}</span></p>
        )}
      </div>

      {error && <p role="alert" className="flex items-center gap-2 text-[13px] text-rose-200 bg-rose-500/10 border border-rose-500/25 rounded-lg px-3 py-2"><AlertCircle size={14} className="flex-shrink-0" /> {error}</p>}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={save} disabled={saving || (!editing && !usable.length)} className="flex items-center gap-2 px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-[#fff] rounded-lg text-sm font-semibold">
          {saving && <Loader2 size={14} className="animate-spin" />}{editing ? "Save changes" : "Turn on this rule"}
        </button>
        <button type="button" onClick={onCancel} className="px-3 py-2 text-white/50 hover:text-white/80 text-sm">Cancel</button>
        {!editing && <p className="text-[12px] text-white/45 basis-full sm:basis-auto">Replies are public. Only comments written from now on get one.</p>}
      </div>
    </section>
  );
}
