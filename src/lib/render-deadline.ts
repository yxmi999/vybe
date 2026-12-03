// Per-request render deadline. Vercel hard-kills a function at maxDuration and
// the client then gets a non-JSON timeout page with no explanation. A route
// wraps its render in withRenderDeadline(); every ffmpeg run inside it (however
// deep — renderClip → runFfmpeg → assembleClips) reads the deadline from async
// context and is killed just before it, so the route can still answer with a
// real error. Code outside withRenderDeadline (cron jobs, scripts) is unchanged.
import { AsyncLocalStorage } from "async_hooks";

const store = new AsyncLocalStorage<number>();

// How long before the function's hard limit to stop ffmpeg: leaves time to
// upload the result or report the timeout.
export const RENDER_DEADLINE_MARGIN_MS = 25_000;

export function withRenderDeadline<T>(deadlineAt: number, fn: () => Promise<T>): Promise<T> {
  return store.run(deadlineAt, fn);
}

export class RenderTimeoutError extends Error {
  constructor() {
    super("Rendering took longer than the server's time limit. Trim the clip shorter or remove heavy effects (blur fill, subtitles, overlays) and try again.");
    this.name = "RenderTimeoutError";
  }
}

type Killable = { kill: (signal: string) => unknown };

// Arms a kill timer for `cmd` if a deadline is active. Call before .run();
// the returned function disarms it and reports whether the timer fired.
// Throws right away when the deadline has already passed.
export function armRenderDeadline(cmd: Killable): () => boolean {
  const at = store.getStore();
  if (at === undefined) return () => false;
  const left = at - Date.now();
  if (left <= 0) throw new RenderTimeoutError();
  let fired = false;
  const timer = setTimeout(() => { fired = true; cmd.kill("SIGKILL"); }, left);
  return () => { clearTimeout(timer); return fired; };
}
