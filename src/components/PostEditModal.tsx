"use client";
// Open one post: check the media, fix the caption, move it to another time,
// approve or unschedule it, post it now, or delete it.
import { useEffect, useState } from "react";
import { format } from "date-fns";
import { AlertCircle, CalendarClock, Loader2, Save, Trash2, X, Zap } from "lucide-react";
import { BrandIcon } from "@/components/BrandIcon";
import { CAPTION_LIMIT, PLATFORM_LABEL } from "@/lib/post-targets";
import { postTitle } from "@/lib/post-title";
import { parseJsonResponse } from "@/lib/utils";

export type EditablePost = {
  id: number; content: string; status: string; scheduledAt: string; platform: string;
  metadata?: string | null; mediaUrls?: string | null; errorMessage?: string | null; publishedAt?: string | null;
};

const LOCAL = "yyyy-MM-dd'T'HH:mm";
const isVideo = (u: string) => /\.(mp4|mov|avi|mkv|webm|m4v)(\?|$)/i.test(u);
const HEADING: Record<string, string> = {
  scheduled: "Scheduled post", draft: "Draft", failed: "Failed post", published: "Posted", publishing: "Going out now",
};
type Action = "save" | "schedule" | "draft" | "now" | "delete";

function parse<T>(raw: string | null | undefined, fallback: T): T {
  try { return raw ? (JSON.parse(raw) as T) : fallback; } catch { return fallback; }
}

export default function PostEditModal({ post, username, onClose, onChanged }: {
  post: EditablePost; username?: string; onClose: () => void;
  /** Something was saved or deleted; reload the list. */
  onChanged: () => void;
}) {
  const media = parse<string[]>(post.mediaUrls, []);
  const video = media.find(isVideo);
  const startTitle = postTitle(post);
  const startAt = format(new Date(post.scheduledAt), LOCAL);
  const [content, setContent] = useState(post.content);
  const [title, setTitle] = useState(startTitle);
  const [at, setAt] = useState(startAt);
  const [busy, setBusy] = useState<Action | null>(null);
  const [confirming, setConfirming] = useState<"delete" | "discard" | "now" | null>(null);
  const [error, setError] = useState("");
  const [mediaGone, setMediaGone] = useState(false);

  const locked = post.status === "published" || post.status === "publishing";
  const limit = CAPTION_LIMIT[post.platform] ?? 5000;
  const over = content.length > limit;
  const dirty = !locked && (content !== post.content || title !== startTitle || at !== startAt);

  function close() {
    if (busy) return;
    if (dirty && confirming !== "discard") { setConfirming("discard"); return; }
    onClose();
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function run(action: Action) {
    setError(""); setConfirming(null);
    const when = new Date(at);
    if (action !== "delete" && action !== "now") {
      if (Number.isNaN(when.getTime())) { setError("Pick a valid date and time."); return; }
      const goesOut = action === "schedule" || (action === "save" && post.status === "scheduled");
      if (goesOut && when.getTime() < new Date().getTime() - 60_000) { setError("That time is in the past. Pick a later one, or use Post now."); return; }
    }
    setBusy(action);
    try {
      const meta = parse<Record<string, unknown>>(post.metadata, {});
      if (title.trim()) meta.videoTitle = title.trim(); else delete meta.videoTitle;
      const res = await fetch("/api/posts", {
        method: action === "delete" ? "DELETE" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "delete" ? { id: post.id } : {
          id: post.id, content,
          metadata: Object.keys(meta).length ? meta : null,
          ...(action === "now" ? { publishNow: true } : { scheduledAt: when.toISOString() }),
          ...(action === "schedule" ? { status: "scheduled", errorMessage: null } : {}),
          ...(action === "draft" ? { status: "draft", errorMessage: null } : {}),
        }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data.error ?? "Couldn't save this post");
      onChanged();
      if (data.post?.status === "failed") { setError(data.post.errorMessage ?? "The platform didn't accept this post."); return; }
      onClose();
    } catch (e) {
      setError(e instanceof TypeError ? "No connection. Nothing was confirmed, so check the calendar before trying again." : e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(null);
    }
  }

  const input = "w-full bg-white/[0.04] border border-white/[0.09] rounded-lg px-3 py-2 text-sm text-white/85 outline-none focus:border-violet-500/50 disabled:opacity-60 placeholder:text-white/40";
  const quiet = "flex items-center justify-center gap-2 px-4 py-2.5 bg-white/[0.05] border border-white/[0.08] text-white/70 rounded-xl text-sm font-medium hover:bg-white/[0.09] disabled:opacity-40 transition-colors";
  const primary = "flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-violet-600 hover:bg-violet-500 text-white rounded-xl text-sm font-semibold disabled:opacity-40 transition-colors";
  const spin = <Loader2 size={14} className="animate-spin" />;
  const blocked = !!busy || over;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/70 backdrop-blur-sm" onClick={close}>
      <div role="dialog" aria-modal="true" aria-label={HEADING[post.status] ?? "Post"} onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[92dvh] overflow-y-auto bg-d14 border border-white/[0.09] rounded-t-2xl sm:rounded-2xl shadow-2xl">
        <div className="flex items-center gap-3 px-5 py-3.5 border-b border-white/[0.06]">
          <BrandIcon platform={post.platform} size={17} />
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-white/90">{HEADING[post.status] ?? "Post"}</h2>
            <p className="text-[12px] text-white/50 truncate">{PLATFORM_LABEL[post.platform] ?? post.platform} · @{username ?? "unknown"}</p>
          </div>
          <button type="button" autoFocus aria-label="Close" onClick={close} className="p-2 rounded-lg text-white/50 hover:text-white hover:bg-white/[0.07]"><X size={16} /></button>
        </div>

        <div className="p-5 grid sm:grid-cols-[190px_minmax(0,1fr)] gap-5">
          <div>
            {mediaGone ? (
              <p className="rounded-xl border border-amber-500/25 bg-amber-500/[0.07] text-amber-200 text-[12px] leading-relaxed p-3">
                This {video ? "video" : "image"} is no longer stored, so the post will fail. Delete it and make a new one.
              </p>
            ) : video ? (
              <video src={video} controls playsInline preload="metadata" onError={() => setMediaGone(true)} className="w-full max-h-[300px] rounded-xl bg-black object-contain" />
            ) : media.length ? (
              <div className="grid grid-cols-2 gap-1.5">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {media.map((u) => <img key={u} src={u} alt="" onError={() => setMediaGone(true)} className="w-full aspect-square object-cover rounded-lg" />)}
              </div>
            ) : (
              <p className="rounded-xl border border-white/[0.07] text-white/50 text-[12px] text-center py-8">Text only</p>
            )}
          </div>

          <div className="space-y-4 min-w-0">
            {post.status === "failed" && post.errorMessage && !error && (
              <p className="flex items-start gap-2 text-[12px] leading-relaxed text-red-200 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2.5 break-words">
                <AlertCircle size={14} className="flex-shrink-0 mt-0.5" /> <span className="min-w-0">{post.errorMessage}</span>
              </p>
            )}
            {(video || startTitle) && (
              <label className="block">
                <span className="block text-[12px] font-medium text-white/60 mb-1.5">Video title</span>
                <input value={title} onChange={(e) => setTitle(e.target.value)} disabled={locked} maxLength={100} className={input} />
              </label>
            )}
            <label className="block">
              <span className="flex justify-between text-[12px] font-medium text-white/60 mb-1.5">
                Caption <span className={over ? "text-red-300" : "text-white/45"}>{content.length}/{limit}</span>
              </span>
              <textarea value={content} onChange={(e) => setContent(e.target.value)} disabled={locked} rows={5} className={`${input} resize-y`} />
            </label>
            {locked ? (
              <p className="text-[13px] text-white/60">
                {post.status === "published" ? `Posted ${format(new Date(post.publishedAt ?? post.scheduledAt), "EEE d MMM, HH:mm")}` : "This post is uploading to the platform right now."}
              </p>
            ) : (
              <label className="block">
                <span className="block text-[12px] font-medium text-white/60 mb-1.5">{post.status === "draft" ? "Planned for" : "Goes out"}</span>
                <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className={`${input} sm:max-w-[240px] [color-scheme:dark]`} />
              </label>
            )}
            {error && <p role="alert" className="flex items-start gap-2 text-[13px] text-red-200 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2.5 break-words"><AlertCircle size={14} className="flex-shrink-0 mt-0.5" /> <span className="min-w-0">{error}</span></p>}
          </div>
        </div>

        {post.status !== "publishing" && <div className="sticky bottom-0 bg-d14 px-5 py-3.5 border-t border-white/[0.06]">
          {confirming ? (
            <div className="flex flex-wrap items-center gap-2" role="alert">
              <p className="text-[13px] text-white/80 mr-auto">
                {confirming === "discard" ? "Close without saving your changes?"
                  : confirming === "now" ? `Post to @${username?.replace(/^@/, "") ?? "this account"} right now?`
                    : post.status === "published" ? "Remove this from Vybe? It stays up on the platform." : "Delete this post for good?"}
              </p>
              <button type="button" className={quiet} onClick={() => setConfirming(null)}>Cancel</button>
              <button type="button" onClick={() => (confirming === "discard" ? onClose() : run(confirming))}
                className={`px-4 py-2.5 rounded-xl text-sm font-semibold text-white ${confirming === "now" ? "bg-violet-600 hover:bg-violet-500" : "bg-red-600 hover:bg-red-500"}`}>
                {confirming === "discard" ? "Discard changes" : confirming === "now" ? "Post now" : "Delete"}
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="button" aria-label="Delete post" title="Delete" disabled={!!busy} onClick={() => setConfirming("delete")}
                  className="p-2.5 rounded-xl text-white/50 hover:text-red-300 hover:bg-red-500/10 disabled:opacity-40">{busy === "delete" ? spin : <Trash2 size={16} />}</button>
              {!locked && (
                <>
                  <button type="button" className={quiet} disabled={blocked} onClick={() => setConfirming("now")}>{busy === "now" ? <>{spin} Posting…</> : <><Zap size={14} /> Post now</>}</button>
                  {post.status === "scheduled" ? (
                    <>
                      <button type="button" className={quiet} disabled={blocked} onClick={() => run("draft")}>{busy === "draft" && spin} Back to draft</button>
                      <button type="button" className={primary} disabled={blocked || !dirty} onClick={() => run("save")}>{busy === "save" ? spin : <Save size={14} />} Save changes</button>
                    </>
                  ) : (
                    <>
                      {post.status === "draft" && <button type="button" className={quiet} disabled={blocked || !dirty} onClick={() => run("save")}>{busy === "save" ? spin : <Save size={14} />} Save</button>}
                      <button type="button" className={primary} disabled={blocked} onClick={() => run("schedule")}>{busy === "schedule" ? spin : <CalendarClock size={14} />} Schedule</button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
          {busy === "now" && <p className="mt-2 text-[12px] text-white/55">Videos can take a minute. Keep this open.</p>}
        </div>}
      </div>
    </div>
  );
}
