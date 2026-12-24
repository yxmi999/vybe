"use client";
// Connected accounts: which ones work, which need reconnecting, what depends
// on each, and connecting new ones.
import { useCallback, useEffect, useState } from "react";
import { formatDistanceToNow, format } from "date-fns";
import {
  AlertCircle, ArrowRight, BookOpen, Check, Loader2, Pause, Play, Plus, RefreshCw, Trash2, Unplug, Users, X,
} from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import PageHeader from "@/components/PageHeader";
import { PLATFORM_LABEL } from "@/lib/post-targets";
import { cn, parseJsonResponse, platformColor, safeFetch } from "@/lib/utils";
import MetaConnectGuide, { matchMetaError } from "./MetaConnectGuide";

type Account = {
  id: number; platform: string; username: string; displayName: string | null; avatarUrl: string | null;
  status: "active" | "paused" | "disconnected"; needsReconnect: boolean;
  scheduled: number; nextPostAt: string | null; pilots: string[]; replyRules: number;
};
type Stat = { accountId: number; followers: number; following: number; posts: number; views: number; fetchedAt: string };
type Result = { kind: "ok"; platform: string; name: string | null } | { kind: "error"; platform: string; detail: string | null };
type Message = { tone: "ok" | "error"; text: string };

const PLATFORMS: { id: string; name: string; what: string; comingSoon?: boolean }[] = [
  { id: "youtube", name: "YouTube", what: "Posts Shorts and videos" },
  { id: "instagram", name: "Instagram", what: "Posts Reels and photos" },
  { id: "tiktok", name: "TikTok", what: "Posts videos or sends drafts" },
  { id: "twitter", name: "X (Twitter)", what: "Coming soon", comingSoon: true },
];
const connectUrl = (platform: string) => `/api/auth/${platform}`;
const canConnect = (platform: string) => PLATFORMS.some((p) => p.id === platform && !p.comingSoon);
const label = (platform: string) => PLATFORM_LABEL[platform] ?? platform;
const handle = (a: { username: string }) => `@${a.username.replace(/^@/, "")}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const STALE_MS = 12 * 3_600_000;
const isStale = (s?: Stat) => !s || Date.now() - Date.parse(s.fetchedAt) > STALE_MS;

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

function statItems(platform: string, s: Stat): [string, number][] {
  if (platform === "youtube") return [["subscribers", s.followers], ["videos", s.posts], ["views", s.views]];
  if (platform === "tiktok") return [["followers", s.followers], ["videos", s.posts], ["likes", s.views]];
  return [["followers", s.followers], ["following", s.following], ["posts", s.posts]];
}

/** What went wrong while connecting, and what to do about it. */
function connectProblem(platform: string, detail: string | null): string {
  if (detail && /access_denied|denied|cancel/i.test(detail)) return "The window was closed or access wasn't allowed, so nothing changed. Connect again when you're ready.";
  if (detail && /invalid_state|state_mismatch/i.test(detail)) return "That connect link expired. Click Connect to get a new one.";
  if (detail && /no YouTube channel|different Vybe account/i.test(detail)) return detail.replace(/^Error: /, "");
  if (platform === "instagram") return matchMetaError(detail)?.fix ?? "Something went wrong on Instagram's side. Try again in a moment.";
  if (platform === "tiktok" && detail) {
    if (/posting permission/i.test(detail)) return "Vybe needs permission to post. Try again and leave every switch on.";
    if (/configured|invalid_client|unauthorized_client|scope/i.test(detail)) return "TikTok isn't available right now. Please contact support.";
    if (/invalid_grant|expired/i.test(detail)) return "The sign-in took too long. Try again.";
  }
  return `${label(platform)} didn't complete the connection. Try again in a moment.`;
}

/** The outcome the platform's sign-in sent us back with. Read once, then dropped from the address. */
function takeResult(): Result | null {
  const q = new URLSearchParams(window.location.search);
  const ok = q.get("connected"), bad = q.get("error");
  if (!ok && !bad) return null;
  window.history.replaceState(null, "", window.location.pathname);
  return ok ? { kind: "ok", platform: ok, name: q.get("name") } : { kind: "error", platform: bad!, detail: q.get("detail") };
}

export default function AccountsPage() {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [stats, setStats] = useState<Record<number, Stat>>({});
  const [statErrors, setStatErrors] = useState<Record<number, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);

  const load = useCallback(async () => {
    const list = await safeFetch<Account[] | null>("/api/accounts?all=1", undefined, null);
    if (!Array.isArray(list)) { setState((s) => (s === "ready" ? s : "error")); return null; }
    setAccounts(list); setState("ready");
    return list;
  }, []);

  const refreshStats = useCallback(async (manual: boolean) => {
    setRefreshing(true); setStatErrors({});
    const data = await safeFetch<{ results: Stat[]; errors: { accountId: number; error: string }[] } | null>("/api/account-stats", { method: "POST" }, null);
    if (data) {
      setStats((prev) => ({ ...prev, ...Object.fromEntries(data.results.map((r) => [r.accountId, r])) }));
      setStatErrors(Object.fromEntries(data.errors.map((e) => [e.accountId, e.error])));
      if (data.errors.length) await load(); // it may have found a dead connection
    } else if (manual) {
      setMessage({ tone: "error", text: "The numbers couldn't be updated. Try again in a moment." });
    }
    setRefreshing(false);
  }, [load]);

  useEffect(() => {
    const t = setTimeout(async () => {
      setResult(takeResult());
      const [list, rows] = await Promise.all([load(), safeFetch<Stat[] | null>("/api/account-stats", undefined, null)]);
      const map = Object.fromEntries((rows ?? []).map((r) => [r.accountId, r]));
      setStats(map);
      // Old or missing numbers update by themselves. This also checks that each connection still works.
      // TikTok may never have numbers (they need an extra permission), so missing ones don't count.
      if (list?.some((a) => a.status === "active" && !a.needsReconnect && isStale(map[a.id]) && (a.platform !== "tiktok" || map[a.id]))) void refreshStats(false);
    }, 0);
    const onFocus = () => { void load(); };
    window.addEventListener("focus", onFocus);
    return () => { clearTimeout(t); window.removeEventListener("focus", onFocus); };
  }, [load, refreshStats]);

  async function change(a: Account, action: "pause" | "resume" | "disconnect"): Promise<void> {
    setMessage(null);
    try {
      const res = await fetch("/api/accounts", {
        method: action === "disconnect" ? "DELETE" : "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "disconnect" ? { id: a.id } : { id: a.id, isActive: action === "resume" }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error);
      setMessage({ tone: "ok", text: `${handle(a)} is ${action === "pause" ? "paused" : action === "resume" ? "active again" : "disconnected"}.` });
    } catch (err) {
      setMessage({ tone: "error", text: err instanceof Error && err.message && !(err instanceof TypeError) ? err.message : `Couldn't change ${handle(a)}. Check your connection and try again.` });
    }
    await load();
  }

  const rank = (a: Account) => (a.needsReconnect ? 0 : a.status === "active" ? 1 : 2);
  const usable = accounts.filter((a) => a.status !== "disconnected").sort((a, b) => rank(a) - rank(b));
  const gone = accounts.filter((a) => a.status === "disconnected");
  const broken = usable.filter((a) => a.needsReconnect);

  return (
    <div className="min-h-full bg-d0a text-white">
      <div className="max-w-4xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <PageHeader eyebrow="Accounts" title="Connected accounts" description="Where your clips get posted. Connect as many as you like." />

        <div className="space-y-3 mb-6 empty:hidden">
          {result?.kind === "ok" && (
            <Banner tone="ok" onClose={() => setResult(null)}>
              {result.name ? `@${result.name.replace(/^@/, "")} is connected to ${label(result.platform)}.` : `Your ${label(result.platform)} account is connected.`}
              {broken.some((a) => a.platform === result.platform) && ` ${handle(broken.find((a) => a.platform === result.platform)!)} still needs reconnecting: pick that account in the ${label(result.platform)} window.`}
            </Banner>
          )}
          {result?.kind === "error" && (
            <Banner tone="error" onClose={() => setResult(null)}>
              <span className="font-semibold">{label(result.platform)} wasn&apos;t connected.</span> {connectProblem(result.platform, result.detail)}
              <span className="mt-2 flex flex-wrap gap-2">
                {result.platform === "instagram" && matchMetaError(result.detail)?.showSwitch && (
                  <button type="button" onClick={() => setGuideOpen(true)} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-xs font-semibold"><BookOpen size={12} /> How to switch</button>
                )}
                {canConnect(result.platform) && <a href={connectUrl(result.platform)} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-xs font-semibold">Try again</a>}
              </span>
              {result.detail && (
                <details className="mt-2 text-xs opacity-70"><summary className="cursor-pointer">Technical details</summary><span className="block mt-1 font-mono break-all">{result.detail}</span></details>
              )}
            </Banner>
          )}
          {message && <Banner tone={message.tone} onClose={() => setMessage(null)}>{message.text}</Banner>}
        </div>

        {/* Your accounts */}
        <section aria-label="Your accounts" className="bg-d12 border border-white/[0.06] rounded-2xl overflow-hidden mb-8">
          <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.05] flex items-center justify-between gap-3">
            <h2 className="text-[15px] font-semibold text-white/85">Your accounts</h2>
            {usable.some((a) => a.status === "active") && (
              <button type="button" onClick={() => refreshStats(true)} disabled={refreshing}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] hover:bg-white/[0.08] text-white/65 text-[12px] font-medium transition-colors disabled:opacity-50">
                <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} /> {refreshing ? "Updating numbers…" : "Update numbers"}
              </button>
            )}
          </div>

          {state === "loading" ? (
            <div className="p-5 space-y-4" aria-label="Loading">
              {[0, 1].map((i) => <div key={i} className="flex gap-3.5"><div className="w-10 h-10 rounded-full bg-white/[0.05] animate-pulse" /><div className="flex-1 h-10 rounded-lg bg-white/[0.04] animate-pulse" /></div>)}
            </div>
          ) : state === "error" ? (
            <div role="alert" className="px-6 py-12 text-center">
              <AlertCircle size={24} className="mx-auto text-amber-300 mb-3" />
              <p className="text-sm text-white/65">Your accounts couldn&apos;t be loaded. They&apos;re still connected.</p>
              <button type="button" onClick={() => { setState("loading"); void load(); }} className="mt-4 px-4 py-2 rounded-lg border border-white/10 bg-white/[0.06] hover:bg-white/[0.1] text-[13px] font-semibold">Try again</button>
            </div>
          ) : usable.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <Users size={26} className="mx-auto text-white/20 mb-3" />
              <p className="text-sm font-medium text-white/65">{gone.length ? "No account is connected right now" : "No accounts yet"}</p>
              <p className="text-[13px] text-white/40 mt-1">Connect one below and Vybe can post your clips there.</p>
            </div>
          ) : (
            <ul>
              {usable.map((a) => <AccountRow key={a.id} account={a} stat={stats[a.id]} statError={statErrors[a.id]} refreshing={refreshing} onChange={change} />)}
            </ul>
          )}
        </section>

        {/* Connect */}
        <h2 className="text-[15px] font-semibold text-white/85 mb-3">Connect an account</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-8">
          {PLATFORMS.map((p) => {
            const count = usable.filter((a) => a.platform === p.id).length;
            const cta = cn("flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-[13px] font-semibold flex-shrink-0 transition-colors",
              count ? "border border-white/[0.1] bg-white/[0.05] hover:bg-white/[0.1] text-white/85" : "bg-violet-600 hover:bg-violet-500 text-white");
            return (
              <div key={p.id} className={cn("flex items-center gap-3 rounded-xl border border-white/[0.07] bg-d12 p-3.5 min-w-0", p.comingSoon && "opacity-60")}>
                <span className="w-10 h-10 rounded-xl bg-white/[0.05] flex items-center justify-center flex-shrink-0"><BrandIcon platform={p.id} size={20} /></span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold text-white/85 truncate">{p.name}</span>
                  <span className="block text-[12px] text-white/45 truncate">{count && !p.comingSoon ? `${count} connected` : p.what}</span>
                </span>
                {!p.comingSoon && (p.id === "instagram" && !count
                  ? <button type="button" onClick={() => setGuideOpen(true)} className={cta}>Connect <ArrowRight size={13} /></button>
                  : <a href={connectUrl(p.id)} className={cta}>{count ? <><Plus size={13} /> Add another</> : <>Connect <ArrowRight size={13} /></>}</a>)}
              </div>
            );
          })}
        </div>

        {gone.length > 0 && (
          <details className="rounded-xl border border-white/[0.06] bg-d12">
            <summary className="cursor-pointer px-4 sm:px-5 py-3 text-[13px] font-medium text-white/60 hover:text-white/85">Disconnected accounts ({gone.length})</summary>
            <p className="px-4 sm:px-5 pb-2 text-[12px] text-white/40">Their past posts and numbers are kept. Reconnect one and it picks up where it left off.</p>
            <ul className="px-4 sm:px-5 pb-3 divide-y divide-white/[0.05]">
              {gone.map((a) => (
                <li key={a.id} className="flex items-center gap-3 py-2.5">
                  <BrandIcon platform={a.platform} size={16} />
                  <span className="flex-1 min-w-0">
                    <span className="block text-[13px] text-white/70 truncate">{handle(a)}</span>
                    {uses(a) && <span className="block text-[12px] text-amber-200/75">Still used by {uses(a)}</span>}
                  </span>
                  {canConnect(a.platform) && <a href={connectUrl(a.platform)} className="text-[13px] font-semibold text-violet-300 hover:text-violet-200">Reconnect</a>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      {guideOpen && (
        <MetaConnectGuide authUrl={connectUrl("instagram")} showSwitch={result?.kind === "error" && result.platform === "instagram" && !!matchMetaError(result.detail)?.showSwitch} onClose={() => setGuideOpen(false)} />
      )}
    </div>
  );
}

/** "3 scheduled posts, 1 pilot and 2 reply rules" — what stops when the account does. */
function uses(a: Account): string {
  const parts = [
    a.scheduled && plural(a.scheduled, "scheduled post"),
    a.pilots.length && plural(a.pilots.length, "pilot"),
    a.replyRules && plural(a.replyRules, "auto-reply rule"),
  ].filter(Boolean) as string[];
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] ?? "";
}

function Banner({ tone, onClose, children }: { tone: "ok" | "error"; onClose: () => void; children: React.ReactNode }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={cn("flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px] leading-relaxed",
      tone === "ok" ? "border-emerald-500/25 bg-emerald-500/[0.08] text-emerald-100" : "border-rose-500/25 bg-rose-500/[0.08] text-rose-100")}>
      {tone === "ok" ? <Check size={15} className="mt-0.5 shrink-0" /> : <AlertCircle size={15} className="mt-0.5 shrink-0" />}
      <div className="flex-1 min-w-0 break-words">{children}</div>
      <button type="button" onClick={onClose} aria-label="Dismiss" className="p-0.5 opacity-60 hover:opacity-100"><X size={14} /></button>
    </div>
  );
}

function AccountRow({ account: a, stat, statError, refreshing, onChange }: {
  account: Account; stat?: Stat; statError?: string; refreshing: boolean;
  onChange: (a: Account, action: "pause" | "resume" | "disconnect") => Promise<void>;
}) {
  const [asking, setAsking] = useState<"pause" | "disconnect" | null>(null);
  const [busy, setBusy] = useState(false);
  const [noAvatar, setNoAvatar] = useState(false);
  const paused = a.status === "paused";
  const affected = uses(a);
  const run = async (action: "pause" | "resume" | "disconnect") => { setAsking(null); setBusy(true); await onChange(a, action); setBusy(false); };
  const [badge, badgeCls] = a.needsReconnect ? ["Needs reconnecting", "bg-amber-500/10 text-amber-200 border-amber-500/30"]
    : paused ? ["Paused", "bg-white/[0.06] text-white/55 border-white/[0.1]"] : ["Connected", "bg-emerald-500/10 text-emerald-300 border-emerald-500/25"];
  const btn = "flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] font-medium text-white/60 hover:text-white hover:bg-white/[0.07] transition-colors disabled:opacity-40";

  return (
    <li className="px-4 sm:px-5 py-4 border-b border-white/[0.05] last:border-0">
      <div className="flex items-start gap-3.5">
        <span className="relative flex-shrink-0">
          {a.avatarUrl && !noAvatar
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={a.avatarUrl} alt="" onError={() => setNoAvatar(true)} referrerPolicy="no-referrer" className="w-10 h-10 rounded-full object-cover border border-white/[0.08]" />
            : <span className={cn("w-10 h-10 rounded-full flex items-center justify-center", platformColor(a.platform))}><BrandIcon platform={a.platform} size={17} fill="#fff" /></span>}
          {a.avatarUrl && !noAvatar && <span className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-d12 border border-white/10 flex items-center justify-center"><BrandIcon platform={a.platform} size={10} /></span>}
        </span>
        <div className={cn("flex-1 min-w-0", paused && "opacity-75")}>
          <div className="flex items-center gap-2 flex-wrap">
            <p className="font-semibold text-sm text-white/90 truncate max-w-full">{a.displayName ?? a.username}</p>
            <span className={cn("text-[11px] font-medium px-2 py-0.5 rounded-full border whitespace-nowrap", badgeCls)}>{badge}</span>
          </div>
          <p className="text-[12px] text-white/45 truncate">{handle(a)} · {label(a.platform)}</p>
          {stat ? (
            <p className="mt-1.5 text-[12px] text-white/45 flex flex-wrap gap-x-3 gap-y-0.5" title={`Updated ${formatDistanceToNow(new Date(stat.fetchedAt), { addSuffix: true })}`}>
              {statItems(a.platform, stat).map(([name, n]) => <span key={name}><span className="font-semibold text-white/75 tabular-nums">{fmt(n)}</span> {name}</span>)}
            </p>
          ) : refreshing && !paused && !a.needsReconnect ? <p className="mt-1.5 text-[12px] text-white/35">Getting its numbers…</p> : null}
          {affected && (
            <p className="mt-1 text-[12px] text-white/45">
              Used by {affected}{a.nextPostAt && ` · next post ${format(new Date(a.nextPostAt), "EEE d MMM 'at' HH:mm")}`}
            </p>
          )}
          {statError && !a.needsReconnect && <p className="mt-1.5 text-[12px] text-amber-200/80">{statError}</p>}
        </div>
      </div>

      {a.needsReconnect && (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-3.5 py-2.5">
          <Unplug size={15} className="text-amber-300 shrink-0" />
          <p className="flex-1 min-w-[200px] text-[13px] text-amber-100/90">
            {label(a.platform)} stopped accepting this connection, so nothing can post there. Reconnect and pick {handle(a)}.
          </p>
          {canConnect(a.platform) && <a href={connectUrl(a.platform)} className="px-3.5 py-2 rounded-lg bg-amber-400 hover:bg-amber-300 text-black text-[13px] font-semibold">Reconnect</a>}
        </div>
      )}

      {asking ? (
        <div role="alertdialog" aria-label={asking === "pause" ? "Pause this account?" : "Disconnect this account?"}
          className={cn("mt-3 rounded-xl border p-3.5", asking === "pause" ? "border-white/[0.1] bg-white/[0.03]" : "border-rose-500/25 bg-rose-500/[0.06]")}>
          <p className="text-[13px] text-white/80">
            {asking === "pause"
              ? `Pause ${handle(a)}? Nothing posts there until you resume it.`
              : `Disconnect ${handle(a)}? Vybe loses access to it. Its past posts and numbers stay, and you can reconnect any time.`}
            {affected && ` This affects ${affected}.${a.scheduled ? " Posts that come due in the meantime are marked as failed, and you can post them again later." : ""}`}
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" autoFocus onClick={() => setAsking(null)} className="px-3.5 py-2 rounded-lg text-[13px] font-semibold text-white/70 hover:bg-white/[0.07]">Cancel</button>
            <button type="button" onClick={() => run(asking)} className={cn("px-3.5 py-2 rounded-lg text-[13px] font-semibold", asking === "pause" ? "bg-violet-600 hover:bg-violet-500" : "bg-rose-600 hover:bg-rose-500")}>
              {asking === "pause" ? "Pause account" : "Disconnect"}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 -ml-2.5 sm:ml-[42px] flex flex-wrap items-center gap-0.5">
          {paused
            ? <button type="button" disabled={busy} onClick={() => run("resume")} className={cn(btn, "text-violet-300 hover:text-violet-200")}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Resume</button>
            : <button type="button" disabled={busy} onClick={() => setAsking("pause")} className={btn}>{busy ? <Loader2 size={13} className="animate-spin" /> : <Pause size={13} />} Pause</button>}
          {!a.needsReconnect && canConnect(a.platform) && <a href={connectUrl(a.platform)} className={btn} title="Sign in again, for example after changing permissions"><RefreshCw size={13} /> Reconnect</a>}
          <button type="button" disabled={busy} onClick={() => setAsking("disconnect")} className={cn(btn, "hover:text-rose-300")}><Trash2 size={13} /> Disconnect</button>
        </div>
      )}
    </li>
  );
}
