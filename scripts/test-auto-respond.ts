/**
 * Auto-reply checks with every platform faked and a throwaway database:
 *   npm run test:auto-respond
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";

const dir = mkdtempSync(join(tmpdir(), "vybe-ar-"));
process.env.VYBE_DATA_DIR = dir;
process.env.TURSO_DATABASE_URL = "";
process.env.TURSO_AUTH_TOKEN = "";
console.error = () => {}; // failures below are on purpose

let failures = 0;
function check(name: string, ok: boolean, got?: unknown) {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
}

// Nothing leaves this machine: reads and replies are answered here.
type Thread = { id: string; video?: string; text?: string; author?: string; hoursAgo?: number; ownerReplied?: boolean; authorId?: string };
let threads: Thread[] = [];
let reads = 0;
let sent: { id: string; text: string }[] = [];
let sendAnswer: () => { status: number; data: unknown } | "timeout" = () => ({ status: 200, data: { id: "r" } });
let readAnswer: ((url: string) => { status: number; data: unknown } | null) = () => null;
const now = Date.now();
const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();

axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = config.url ?? "";
  const reply = (status: number, data: unknown) => {
    const res = { data, status, statusText: "", headers: {}, config };
    if (status >= 400) throw new AxiosError("failed", undefined, config, null, res);
    return res;
  };
  if (config.method === "post") {
    const body = String(config.data);
    const yt = url.includes("googleapis");
    const a = sendAnswer();
    if (a === "timeout") throw new AxiosError("timeout", "ECONNABORTED", config);
    if (a.status < 400) sent.push(yt ? { id: JSON.parse(body).snippet.parentId, text: JSON.parse(body).snippet.textOriginal } : { id: url.split("/").at(-2)!, text: new URLSearchParams(body).get("message")! });
    return reply(a.status, a.data);
  }
  reads++;
  const custom = readAnswer(url);
  if (custom) return reply(custom.status, custom.data);
  if (url.includes("googleapis")) {
    return reply(200, { items: threads.map((t) => ({
      snippet: { videoId: t.video ?? "v1", canReply: true, topLevelComment: { id: t.id, snippet: { textOriginal: t.text ?? "nice", authorDisplayName: t.author ?? `@${t.id}`, authorChannelId: { value: t.authorId ?? "X" }, publishedAt: iso(t.hoursAgo ?? 0.01) } } },
      ...(t.ownerReplied ? { replies: { comments: [{ snippet: { authorChannelId: { value: "ME" } } }] } } : {}),
    })) });
  }
  return reply(200, { data: threads.map((t) => ({ id: t.id, text: t.text ?? "nice", username: t.author ?? t.id, timestamp: iso(t.hoursAgo ?? 0.01) })) });
};

async function main() {
  const { migrate } = await import("../src/lib/migrate");
  const { client, db } = await import("../src/lib/db");
  const { accounts, autoResponses, autoResponseLog, posts } = await import("../src/lib/schema");
  const { eq } = await import("drizzle-orm");
  const { runAutoResponder } = await import("../src/lib/auto-responder");
  const { pickRule, ruleWords, unusedRules } = await import("../src/lib/auto-reply");
  await migrate();
  await client.execute("INSERT INTO users (id, email, name, password_hash) VALUES (1,'a@example.com','a','x')");

  // Each scenario starts from one account, two videos and one rule last checked an hour ago.
  let accountId = 0;
  const reset = async (rule: Partial<typeof autoResponses.$inferInsert> = {}, account: Partial<typeof accounts.$inferInsert> = {}) => {
    for (const t of ["auto_response_log", "auto_responses", "posts", "accounts"]) await client.execute(`DELETE FROM ${t}`);
    const [a] = await db.insert(accounts).values({ userId: 1, platform: "youtube", username: "@me", platformUserId: "ME", accessToken: "t", refreshToken: "r", tokenExpiry: Math.floor(now / 1000) + 40 * 86400, ...account }).returning();
    accountId = a.id;
    for (const id of ["v1", "v2"]) await db.insert(posts).values({ accountId: a.id, platform: a.platform, content: id, scheduledAt: iso(5), publishedAt: iso(5), status: "published", platformPostId: id });
    await db.insert(autoResponses).values({ accountId: a.id, responseTemplate: "Thanks {name}", createdAt: iso(100), lastCheckedAt: iso(1), ...rule });
    threads = []; sent = []; reads = 0; sendAnswer = () => ({ status: 200, data: { id: "r" } }); readAnswer = () => null;
  };
  const rule = async () => (await db.select().from(autoResponses).where(eq(autoResponses.accountId, accountId)))[0];
  const log = () => db.select().from(autoResponseLog);
  const error = (status: number, reason: string) => () => ({ status, data: { error: { message: reason, errors: [{ reason }] } } });

  // ── Words ──
  const R = (id: number, triggerKeyword: string | null) => ({ id, triggerKeyword, responseTemplate: "x" });
  const ruleMatches = (text: string, words: string) => pickRule([R(1, words)], text) !== null;
  check("words, exclusions and whole-word matching",
    ruleMatches("the LINK?", "link, -scam") && !ruleMatches("link is a scam", "link, -scam") && !ruleMatches("unlinked", "link") && ruleMatches("hello", "-scam") && !ruleMatches("Scam!", "-scam"));
  check("a silenced comment doesn't fall through to the thank-you rule", pickRule([R(1, "link, -scam"), R(2, null)], "link? scam") === null && pickRule([R(1, "link, -scam"), R(2, null)], "great")?.id === 2);
  check("exclusions alone still mean every comment", ruleWords("-scam").include.length === 0);
  check("a second catch-all is reported as unused", [...unusedRules([R(1, null), R(2, "link"), R(3, null)])].join() === "3");

  // ── Who gets a reply ──
  await reset();
  threads = [{ id: "a", author: "@sam" }, { id: "b", author: "@sam" }, { id: "c", author: "@sam", video: "v2" }, { id: "d", authorId: "ME" }, { id: "e", ownerReplied: true }, { id: "f", video: "other" }, { id: "g", hoursAgo: 2 }];
  let r = await runAutoResponder();
  check("one request for the whole YouTube channel", reads === 1, reads);
  check("one reply per person per video; own, answered, foreign and old ones skipped", sent.map((s) => s.id).sort().join() === "a,c", sent);
  check("name filled in, count kept", sent[0].text === "Thanks sam" && (await rule()).repliesSent === 2);
  await runAutoResponder();
  check("a second run sends nothing", sent.length === 2 && r.replied === 2);

  await reset({ createdAt: iso(1000), lastCheckedAt: iso(500) });
  threads = [{ id: "old", hoursAgo: 72 }, { id: "new", hoursAgo: 5 }];
  await runAutoResponder();
  check("after a long break, only the last 48 hours are answered", sent.map((s) => s.id).join() === "new", sent);

  await reset({ lastCheckedAt: iso(0.02) });
  await runAutoResponder();
  threads = [{ id: "late", hoursAgo: 0.015 }];
  await runAutoResponder();
  check("a comment that shows up late is still answered", sent.length === 1, sent);

  await reset();
  threads = Array.from({ length: 14 }, (_, i) => ({ id: `n${i}`, hoursAgo: 0.5 - i * 0.01 }));
  r = await runAutoResponder();
  check("10 per check, oldest first, the rest announced", sent.length === 10 && sent[0].id === "n0" && r.skipped === 4 && /next checks/.test(r.errors[0] ?? ""), r);
  await runAutoResponder();
  check("the rest go out next time", sent.length === 14);

  // ── When sending goes wrong ──
  await reset();
  threads = [{ id: "a" }, { id: "b" }];
  sendAnswer = error(403, "quotaExceeded");
  r = await runAutoResponder();
  check("daily limit: stops at once, comment not lost, clear reason", r.failed === 0 && (await log()).length === 0 && /daily limit/.test((await rule()).lastError ?? ""), r);
  sendAnswer = () => ({ status: 200, data: { id: "r" } });
  await runAutoResponder();
  check("and both are answered later, error cleared", sent.length === 2 && (await rule()).lastError === null, sent);

  await reset();
  threads = [{ id: "a" }];
  sendAnswer = () => "timeout";
  await runAutoResponder();
  sendAnswer = () => ({ status: 200, data: { id: "r" } });
  await runAutoResponder();
  check("after a timeout it never risks a second reply", sent.length === 0 && (await log())[0].status === "failed");

  await reset();
  threads = Array.from({ length: 8 }, (_, i) => ({ id: `x${i}` }));
  sendAnswer = error(403, "forbidden");
  r = await runAutoResponder();
  check("gives up after 3 refusals in a row", r.failed === 3, r);

  await reset();
  threads = [{ id: "a" }, { id: "b" }];
  let first = true;
  sendAnswer = () => { if (first) { first = false; return error(404, "parentCommentNotFound")(); } return { status: 200, data: { id: "r" } }; };
  await runAutoResponder();
  check("a comment deleted meanwhile isn't a rule problem", sent.length === 1 && (await rule()).lastError === null);

  // ── Accounts ──
  await reset({}, { refreshToken: null, tokenExpiry: 1 });
  await runAutoResponder();
  check("lost connection: nothing asked, rule says so", reads === 0 && /Reconnect/.test((await rule()).lastError ?? ""));
  await reset({}, { platformUserId: null });
  threads = [{ id: "a" }];
  await runAutoResponder();
  check("never replies when it can't tell its own comments apart", sent.length === 0);
  await reset({}, { isActive: false });
  threads = [{ id: "a" }];
  await runAutoResponder();
  check("paused account: nothing sent", sent.length === 0 && reads === 0);

  await reset({}, { platform: "instagram", refreshToken: null });
  threads = [{ id: "i1", author: "kim" }, { id: "i2", author: "me" }];
  readAnswer = (u) => (u.includes("/v1/") ? { status: 400, data: { error: { message: "gone", code: 100, error_subcode: 33 } } } : null);
  await runAutoResponder();
  check("Instagram: a deleted post doesn't stop the others", sent.map((s) => s.id).join() === "i1" && (await rule()).lastError === null, { sent, e: (await rule()).lastError });
  await reset({}, { platform: "instagram", refreshToken: null });
  threads = [{ id: "i1" }];
  sendAnswer = () => ({ status: 400, data: { error: { message: "removed", code: 190 } } });
  await runAutoResponder();
  const [acct] = await db.select().from(accounts);
  check("Instagram access removed: comment kept, account flagged", (await log()).length === 0 && acct.tokenExpiry === 1);

  // ── Deleting the account ──
  await reset();
  threads = [{ id: "a" }];
  await runAutoResponder();
  const { deleteUserAccount, exportUserData } = await import("../src/lib/account");
  const data = await exportUserData(1);
  check("reply history is in the data export", data?.autoReplyHistory.length === 1);
  await deleteUserAccount(1);
  check("and is erased with the account", (await log()).length === 0);
  client.close();
}

main()
  .catch((e) => { console.log(e); failures++; })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows file lock */ }
    console.log(failures ? `\n✗ ${failures} check(s) failed` : "\n✓ all auto-reply checks passed");
    process.exit(failures ? 1 : 0);
  });
