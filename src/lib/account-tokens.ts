// Keeping connected accounts usable: refresh short-lived tokens, and notice
// when a connection is dead so the app can ask for a reconnect up front instead
// of failing at post time.
import axios from "axios";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "./db";
import { accounts } from "./schema";
import * as tiktok from "./platforms/tiktok";
import * as twitter from "./platforms/twitter";
import * as youtube from "./platforms/youtube";

type Account = typeof accounts.$inferSelect;
export type AccountStatus = "active" | "paused" | "disconnected";

const nowSec = () => Math.floor(Date.now() / 1000);

/** What the browser may know about a connection, derived from the stored tokens. */
export function connectionState(a: Pick<Account, "platform" | "accessToken" | "refreshToken" | "tokenExpiry" | "isActive">): { status: AccountStatus; needsReconnect: boolean } {
  if (!a.accessToken) return { status: "disconnected", needsReconnect: true };
  const expired = (a.tokenExpiry ?? 0) <= nowSec();
  return {
    status: a.isActive === false ? "paused" : "active",
    // Instagram has one 60-day token; the others get new ones from a refresh token.
    needsReconnect: a.platform === "instagram" ? !!a.tokenExpiry && expired : expired && !a.refreshToken,
  };
}

/** Remember that the platform refused this connection for good (see connectionState). */
export async function markConnectionDead(a: Account): Promise<void> {
  await db.update(accounts).set({ refreshToken: null, tokenExpiry: 1 })
    // Unless it was reconnected (or refreshed by another run) in the meantime.
    .where(and(
      eq(accounts.id, a.id), eq(accounts.accessToken, a.accessToken),
      a.refreshToken ? eq(accounts.refreshToken, a.refreshToken) : isNull(accounts.refreshToken),
    ));
}

const isRevoked = (err: unknown) =>
  (axios.isAxiosError(err) && (err.response?.data as { error?: unknown } | undefined)?.error === "invalid_grant")
  || (err instanceof Error && /invalid_grant|token was invalid/i.test(err.message));

const FRESH_FOR = 300;

async function freshToken(
  account: Account, name: string,
  refresh: (token: string) => Promise<{ access_token: string; refresh_token?: string; expires_in?: number }>, ttl: number,
): Promise<string> {
  if (!account.accessToken) throw new Error(`${name} is disconnected. Reconnect it on the Accounts page.`);
  if ((account.tokenExpiry ?? 0) - nowSec() > FRESH_FOR) return account.accessToken;
  const dead = `Your ${name} connection expired. Reconnect ${name} on the Accounts page.`;
  if (!account.refreshToken) throw new Error(dead);
  try {
    const t = await refresh(account.refreshToken);
    await db.update(accounts).set({
      accessToken: t.access_token,
      ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}),
      tokenExpiry: nowSec() + (t.expires_in ?? ttl),
    }).where(eq(accounts.id, account.id));
    return t.access_token;
  } catch (err) {
    if (!isRevoked(err)) throw err;
    // Refresh tokens can be single-use: another run may just have used this one.
    const [cur] = await db.select().from(accounts).where(eq(accounts.id, account.id)).limit(1);
    if (cur && cur.accessToken !== account.accessToken && (cur.tokenExpiry ?? 0) - nowSec() > FRESH_FOR) return cur.accessToken;
    await markConnectionDead(account);
    throw new Error(dead);
  }
}

export const getFreshYoutubeToken = (a: Account) => freshToken(a, "YouTube", youtube.refreshAccessToken, 3600);
export const getFreshTiktokToken = (a: Account) => freshToken(a, "TikTok", tiktok.refreshAccessToken, 7200);
export const getFreshTwitterToken = (a: Account) => freshToken(a, "X", twitter.refreshAccessToken, 7200);
