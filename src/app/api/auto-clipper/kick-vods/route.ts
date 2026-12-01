import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { getKickVods, parseKickSlug, KickBlockedError } from "@/lib/kick";

// A Kick channel + its past broadcasts. The VOD ids are Kick's web-API ids —
// the ones its playback endpoint (and so the VOD cutter) accepts.
export async function POST(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { channel } = await req.json();
  const slug = channel ? parseKickSlug(String(channel)) : "";
  if (!slug) return NextResponse.json({ error: "Enter a Kick channel" }, { status: 400 });

  try {
    const data = await getKickVods(slug);
    if (!data) return NextResponse.json({ error: `Channel "${slug}" not found on Kick` }, { status: 404 });
    return NextResponse.json({
      channel: {
        id: data.channel.id,
        login: data.channel.slug,
        displayName: data.channel.displayName,
        avatar: data.channel.avatar,
      },
      vods: data.vods
        .filter((v) => !v.recording && v.durationSec > 0)
        .map((v) => ({
          uuid: v.uuid, title: v.title, startTime: v.startTime, durationSec: v.durationSec,
          views: v.views, thumbnail: v.thumbnail,
        })),
    });
  } catch (err) {
    if (err instanceof KickBlockedError) {
      return NextResponse.json({ error: "Kick blocked the request (Cloudflare). Try again in a moment." }, { status: 502 });
    }
    console.error("[auto-clipper/kick-vods]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load Kick VODs" },
      { status: 500 },
    );
  }
}
