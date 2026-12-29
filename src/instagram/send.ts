import { config } from "../config.ts";
import { db } from "../db.ts";
import { readToken } from "./token.ts";

type Outcome = "sent" | "rejected" | "unknown";

/**
 * Sends one DM at most once per replyKey. The claim comes first, so a crash or an unclear answer
 * costs a missing reply and never a double one. Throws only when the claim itself cannot be stored.
 */
export async function sendReply(replyKey: string, recipientId: string, text: string): Promise<void> {
  const claim = await db().query("INSERT INTO replies (reply_key) VALUES ($1) ON CONFLICT DO NOTHING", [replyKey]);
  if (claim.rowCount === 0) return;
  const outcome = await deliver(recipientId, text);
  if (outcome !== "sent") console.error(`reply_${outcome}`);
  await db().query("UPDATE replies SET outcome = $2 WHERE reply_key = $1", [replyKey, outcome])
    .catch(() => console.error("reply_outcome_not_recorded"));
}

async function deliver(recipientId: string, text: string): Promise<Outcome> {
  const token = await readToken().catch(() => null);
  if (!token) return "rejected";
  try {
    const response = await fetch(`https://graph.instagram.com/v27.0/${config().IG_ACCOUNT_ID}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: trimToBytes(text, 1000) } }),
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return "sent";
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
