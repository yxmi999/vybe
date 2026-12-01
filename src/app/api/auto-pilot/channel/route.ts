import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { getArchiveVods, parseTwitchLogin } from "@/lib/twitch-gql";
import { getKickVods, parseKickSlug, KickBlockedError } from "@/lib/kick";

// GET /api/auto-pilot/channel?login=xqc[&platform=kick] — a quick look at a
// Twitch or Kick channel for the schedule builder: who it is, and their latest
// VODs (the newest thumbnail doubles as the backdrop for framing the clip look
// in the live preview).
export async function GET(req: NextRequest) {
  const session = await getServerSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const raw = req.nextUrl.searchParams.get("login") ?? "";
  const kick = req.nextUrl.searchParams.get("platform") === "kick";

  if (kick) {
    const slug = parseKickSlug(raw);
    if (!slug || !/^[a-z0-9_-]{2,30}$/.test(slug)) {
      return NextResponse.json({ error: "Enter a Kick channel name or link." }, { status: 400 });
    }
    try {
      const data = await getKickVods(slug);
      if (!data) return NextResponse.json({ error: `No Kick channel called "${slug}".` }, { status: 404 });
      return NextResponse.json({
        login: data.channel.slug,
        displayName: data.channel.displayName,
        avatar: data.channel.avatar,
        vods: data.vods.filter((v) => !v.recording).slice(0, 3).map((v) => ({
          title: v.title, thumbnail: v.thumbnail, durationSec: v.durationSec, startTime: v.startTime,
        })),
      });
    } catch (err) {
      const msg = err instanceof KickBlockedError ? "Kick is busy right now — try again in a moment." : "Couldn't reach Kick — try again.";
      return NextResponse.json({ error: msg }, { status: 502 });
    }
  }

  const login = parseTwitchLogin(raw);
  if (!login || !/^[a-zA-Z0-9_]{2,25}$/.test(login)) {
    return NextResponse.json({ error: "Enter a Twitch channel name or link." }, { status: 400 });
  }

  try {
    const data = await getArchiveVods(login);
    if (!data) return NextResponse.json({ error: `No Twitch channel called "${login}".` }, { status: 404 });
    return NextResponse.json({
      login,
      displayName: data.channel.displayName,
      avatar: data.channel.avatar,
      vods: data.vods.slice(0, 3).map((v) => ({
        title: v.title, thumbnail: v.thumbnail, durationSec: v.durationSec, startTime: v.startTime,
      })),
    });
  } catch {
    return NextResponse.json({ error: "Couldn't reach Twitch — try again." }, { status: 502 });
  }
}
