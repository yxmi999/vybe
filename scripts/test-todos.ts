/** To-do parsing and link rules: npx tsx scripts/test-todos.ts */
import { cleanTodo, cleanUrl, describeLink, parseLines } from "../src/lib/todo-items";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? "✓" : "✗"} ${name}${!cond && detail !== undefined ? `  → ${JSON.stringify(detail)}` : ""}`);
  if (!cond) failures++;
}
const kind = (u: string) => describeLink(cleanUrl(u) ?? "").kind;

const p = parseLines("- https://clips.twitch.tv/Abc trim to 30s\n\n2. record intro\nintro idea: www.youtube.com/watch?v=x\n");
check("lines split, bullets dropped", p.length === 3 && p[1].title === "record intro", p);
check("words next to a link become its note", p[0].note === "trim to 30s" && p[0].url === "https://clips.twitch.tv/Abc" && p[2].note === "intro idea", p);
check("www gets https", p[2].url === "https://www.youtube.com/watch?v=x", p[2]);
check("a plain sentence isn't a link", parseLines("ask bob e.g. about v1.2/3")[0].url === null);
check("only web links are kept", cleanUrl("javascript:alert(1)") === null && cleanUrl("file:///c:/x") === null && cleanUrl("https://nodot") === null);
check("clips open in the editor", ["clips.twitch.tv/Abc", "twitch.tv/me/clip/Abc", "kick.com/me/clips/clip_1", "https://kick.com/me?clip=clip_1", "youtu.be/abc", "youtube.com/shorts/abc", "https://vm.tiktok.com/x", "tiktok.com/@a/video/1", "instagram.com/reel/x", "rumble.com/v123-x.html"].every((u) => kind(u) === "clip"));
check("full streams go to the Auto-Clipper", ["twitch.tv/videos/123", "kick.com/me/videos/abc-1", "kick.com/video/abc-1"].every((u) => kind(u) === "stream"));
check("a cut from a stream opens in the editor", kind("https://twitch.tv/videos/123?t=5&d=30") === "clip");
check("channels and other sites just open", ["twitch.tv/me", "kick.com/me", "youtube.com/@me", "tiktok.com/@me", "https://example.com/a"].every((u) => kind(u) === "other"));
check("lookalike sites aren't trusted", kind("https://nottwitch.tv/videos/1") === "other");
check("empty, broken and long rows refused", [{}, null, { url: "javascript:1" }, { title: "x".repeat(301) }].every((x) => typeof cleanTodo(x) === "string"));

console.log(failures ? `\n✗ ${failures} check(s) failed` : "\n✓ all to-do checks passed");
process.exit(failures ? 1 : 0);
