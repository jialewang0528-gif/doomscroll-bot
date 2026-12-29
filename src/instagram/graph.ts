import { createHmac } from "node:crypto";
import { config } from "../config.ts";

/**
 * One call about our own account on Meta's Graph API. The token travels only in a header, never in the address.
 * The proof shows Meta that the caller also holds the app secret, so a leaked token alone is not enough.
 */
export function callGraph(edge: "" | "/messages", token: string, init: RequestInit = {}): Promise<Response> {
  const { IG_ACCOUNT_ID, META_APP_SECRET } = config();
  const url = new URL(`https://graph.facebook.com/v27.0/${IG_ACCOUNT_ID}${edge}`);
  url.searchParams.set("appsecret_proof", createHmac("sha256", META_APP_SECRET).update(token).digest("hex"));
  return fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
}
