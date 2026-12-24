import { db } from "./db";
import { accounts } from "./schema";
import { and, eq } from "drizzle-orm";
import * as tiktok from "./platforms/tiktok";
import { getFreshTiktokToken } from "./account-tokens";

/**
 * Load one of the user's TikTok accounts and return a usable access token,
 * refreshing it first if it is about to expire.
 */
export async function getTiktokAccount(userId: number, accountId: number) {
  const [account] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.userId, userId), eq(accounts.platform, "tiktok")))
    .limit(1);
  if (!account) return null;

  return { account, accessToken: await getFreshTiktokToken(account) };
}

/** Vybe was removed in the TikTok app; only reconnecting helps. */
export const isTiktokRevoked = (err: unknown) => err instanceof tiktok.TikTokApiError && err.code === "access_token_invalid";

/** Human-readable text for TikTok's Content Posting API error codes. */
export function tiktokErrorMessage(err: unknown): string {
  if (err instanceof tiktok.TikTokApiError) {
    switch (err.code) {
      case "spam_risk_too_many_posts":
      case "spam_risk_user_banned_from_posting":
        return "TikTok isn't letting this account post right now (daily posting limit reached). Try again later.";
      case "reached_active_user_cap":
        return "Vybe has hit TikTok's daily posting limit. Please try again later.";
      case "unaudited_client_can_only_post_to_private_accounts":
        return "TikTok only allows private posts from Vybe for now. Use “Send to TikTok drafts” and publish from the TikTok app instead.";
      case "privacy_level_option_mismatch":
        return "That privacy option isn't available for this account. Pick another one.";
      case "access_token_invalid":
        return "TikTok stopped accepting this connection. Reconnect TikTok on the Accounts page.";
      case "scope_not_authorized":
        return "Your TikTok connection is missing permissions. Reconnect TikTok on the Accounts page.";
      default:
        return `TikTok error: ${err.message}`;
    }
  }
  return err instanceof Error ? err.message : String(err);
}
