import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { renderClip } from "@/lib/clip-render";
import { withRenderDeadline, RenderTimeoutError } from "@/lib/render-deadline";

export const maxDuration = 300;
// Stop ffmpeg this long before Vercel kills the function, leaving room to
// answer with a real error instead of the platform's timeout page.
const DEADLINE_MARGIN_MS = 25_000;

export async function POST(req: NextRequest) {
  const deadlineAt = Date.now() + maxDuration * 1000 - DEADLINE_MARGIN_MS;
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json();
  if (!body?.videoUrl) return NextResponse.json({ error: "videoUrl is required" }, { status: 400 });

  try {
    // Editor exports derive from an already-counted clip: ledger it (so free-tier
    // TTL applies) but don't charge it against the monthly quota.
    const { url } = await withRenderDeadline(deadlineAt, () =>
      renderClip({ ...body, userId: session.userId, recordKind: "export", countsQuota: false }));
    return NextResponse.json({ url });
  } catch (err) {
    console.error("[clips/process]", err);
    if (err instanceof RenderTimeoutError) return NextResponse.json({ error: err.message }, { status: 504 });
    return NextResponse.json({ error: err instanceof Error ? err.message : "Processing failed" }, { status: 500 });
  }
}
