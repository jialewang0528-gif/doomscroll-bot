import { db } from "../db.ts";
import { Failure } from "../media/failure.ts";
import { callGraph } from "./graph.ts";
import { readToken } from "./token.ts";

type Outcome = "sent" | "rejected" | "unknown" | "too_busy";

/**
 * Sends one DM at most once per replyKey. The claim comes right before the call, so a crash or an unclear answer
 * costs a missing reply and never a double one. When it is certain that nothing was sent, the claim is not kept:
 * without a usable token it returns, and the reply can be sent later. When our database is away or Meta says it is
 * too busy, it throws, so the caller can try again.
 * An unsend at the same moment can still be answered once: Meta tells us about it later than it happens, so no check
 * here could close that gap.
 */
export async function sendReply(replyKey: string, recipientId: string, text: string): Promise<void> {
  const token = await usableToken();
  if (!token) return;
  const claim = await db().query("INSERT INTO replies (reply_key) VALUES ($1) ON CONFLICT DO NOTHING", [replyKey]);
  if (claim.rowCount === 0) return;
  const outcome = await deliver(token, recipientId, text);
  if (outcome === "too_busy") {
    await db().query("DELETE FROM replies WHERE reply_key = $1", [replyKey]);
    throw new Failure("meta_http_429", "wait");
  }
  if (outcome !== "sent") console.error(`reply_${outcome}`);
  await db().query("UPDATE replies SET outcome = $2 WHERE reply_key = $1", [replyKey, outcome])
    .catch(() => console.error("reply_outcome_not_recorded"));
}

async function usableToken(): Promise<string | null> {
  try {
    const token = await readToken();
    if (!token) console.error("reply_without_token", "instagram_token_missing");
    return token;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "setting_unreadable") throw error;
    console.error("reply_without_token", "setting_unreadable");
    return null;
  }
}

async function deliver(token: string, recipientId: string, text: string): Promise<Outcome> {
  try {
    const response = await callGraph("/messages", token, {
      method: "POST",
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: trimToBytes(text, 1000) } }),
    });
    if (response.ok) return "sent";
    if (response.status === 429) return "too_busy";
    return response.status >= 400 && response.status < 500 ? "rejected" : "unknown";
  } catch {
    return "unknown";
  }
}

/** encodeInto only ever writes whole characters, so nothing is cut in half. */
export function trimToBytes(text: string, bytes: number): string {
  const whole = text.toWellFormed();
  return whole.slice(0, new TextEncoder().encodeInto(whole, new Uint8Array(bytes)).read);
}
