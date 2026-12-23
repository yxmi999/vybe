// Run: npm run test:ytdlp-error
import assert from "node:assert/strict";
import { classifyYtDlpError, ytDlpBlockMessage, ytDlpErrorText } from "../src/lib/ytdlp-error";

const cases = [
  ["ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies", "blocked"],
  ["ERROR: [youtube] abc: Sign in to confirm you're not a bot.", "blocked"],
  ["ERROR: unable to download webpage: HTTP Error 429: Too Many Requests", "blocked"],
  ["ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.", "age"],
  ["ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video", "private"],
  ["ERROR: [youtube] abc: Join this channel to get access to members-only content", "private"],
  ["ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader", "unavailable"],
  ["ERROR: unable to download video data: HTTP Error 403: Forbidden", "other"],
] as const;
for (const [text, want] of cases) assert.equal(classifyYtDlpError(text), want, text);

assert.equal(ytDlpErrorText({ stderr: "a", message: "b" }), "a");
assert.doesNotMatch(ytDlpBlockMessage("blocked")!, /private/i);
delete process.env.VYBE_DESKTOP;
assert.match(ytDlpBlockMessage("blocked")!, /desktop app/);
process.env.VYBE_DESKTOP = "1";
assert.doesNotMatch(ytDlpBlockMessage("blocked")!, /desktop app/);
assert.equal(ytDlpBlockMessage("private"), null);
console.log(`ytdlp-error: ${cases.length} classifications and messages OK`);
