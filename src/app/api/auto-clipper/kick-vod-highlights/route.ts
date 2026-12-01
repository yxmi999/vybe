import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { parseKeywords } from "@/lib/chat-highlights";
import { scanKickVodHighlights } from "@/lib/kick-highlights";
import { aiRateLimit } from "@/lib/ai-limit";

export const maxDuration = 300;

// The scanner itself lives in @/lib/kick-highlights (shared with Auto-Pilot).
export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const aiLimited = await aiRateLimit(session.userId);
  if (aiLimited) return aiLimited;

  const { channelId, startTime, durationSec, count = 10, keywords, vodRef } = await req.json();
  try {
    const res = await scanKickVodHighlights({
      channelId: Number(channelId),
      startTime: String(startTime ?? ""),
      durationSec: Number(durationSec),
      count: Number(count) || 10,
      keywords: parseKeywords(keywords),
      vodRef: vodRef ? String(vodRef) : undefined,
    });
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
    const { ok: _ok, ...data } = res;
    void _ok;
    return NextResponse.json(data);
  } catch (err) {
    console.error("[auto-clipper/kick-vod-highlights]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to scan the VOD" },
      { status: 500 },
    );
  }
}
