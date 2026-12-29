import type pg from "pg";
import { config } from "../config.ts";
import { db, inTransaction } from "../db.ts";
import type { IncomingEvent, IncomingItem, ItemStatus } from "../types.ts";
import { admitRun } from "./cap.ts";
import { sameSecret } from "./signature.ts";

export type Reply = { key: string; to: string; text: string };
export type Run = { itemId: string; attempt: number };
export type StartRun = (itemId: string, attempt: number) => Promise<void>;

type MessageEvent = Exclude<IncomingEvent, { type: "deleted" }>;
type StoredItem = {
  id: string; mid: string; sent_at: Date; status: ItemStatus; attempt: number; title: string | null; caption: string | null;
};

/**
 * Handles every event in order and resolves only when all of them are saved and started.
 * One bad event does not stop the rest, but it does fail the delivery, so Meta sends it again.
 * Replies are returned, not sent: they are safe to work out again and must never delay the answer to Meta.
 */
export async function receive(events: IncomingEvent[], start: StartRun): Promise<Reply[]> {
  const replies: Reply[] = [];
  let incomplete = false;
  for (const event of events) {
    try {
      replies.push(...(await receiveOne(event, start)));
    } catch {
      incomplete = true;
      console.error("receive_event_failed");
    }
  }
  if (incomplete) throw new Error("receive_incomplete");
  return replies;
}

async function receiveOne(event: IncomingEvent, start: StartRun): Promise<Reply[]> {
  if (event.type === "text" && sameSecret(event.text, config().PAIRING_CODE)) return pair(event.senderId);
  if (event.senderId !== (await ownerId())) return [];
  if (event.type === "deleted") {
    await unsend(event.mid);
    return [];
  }
  const { runs, replies } = await save(event);
  await startAll(runs, start);
  return replies;
}

export async function ownerId(): Promise<string | null> {
  const { rows } = await db().query<{ sender_id: string }>("SELECT sender_id FROM owner");
  return rows[0]?.sender_id ?? null;
}

/** The single-row table decides the winner. The code itself is never stored, even when the owner repeats it. */
async function pair(senderId: string): Promise<Reply[]> {
  await db().query("INSERT INTO owner (sender_id) VALUES ($1) ON CONFLICT DO NOTHING", [senderId]);
  if (senderId !== (await ownerId())) return [];
  return [{ key: "paired", to: senderId, text: "Paired. Share a reel with me and I'll read it for Claude." }];
}

/**
 * Saving and unsending the same message take the same lock, so one always sees what the other committed.
 * A plain check would miss an unsend that commits between the check and the insert.
 */
async function lockMessage(client: pg.PoolClient, mid: string): Promise<void> {
  // A frozen server must not keep holding locks that later deliveries need.
  await client.query(`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '3s', true),
    set_config('idle_in_transaction_session_timeout', '5s', true)`);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mid:' || $1, 0))", [mid]);
}

/** Any stored video becomes unreferenced here, which is what makes the daily job delete it. */
async function unsend(mid: string): Promise<void> {
  await inTransaction(async (client) => {
    await lockMessage(client, mid);
    await client.query("INSERT INTO deleted_mids (mid) VALUES ($1) ON CONFLICT DO NOTHING", [mid]);
    await client.query("DELETE FROM items WHERE mid = $1", [mid]);
    await client.query("DELETE FROM messages WHERE mid = $1", [mid]);
  });
}

async function save(event: MessageEvent): Promise<{ runs: Run[]; replies: Reply[] }> {
  return inTransaction(async (client) => {
    await lockMessage(client, event.mid);
    const unsent = await client.query("SELECT 1 FROM deleted_mids WHERE mid = $1", [event.mid]);
    if (unsent.rowCount) return { runs: [], replies: [] };
    if (event.text) {
      await client.query("INSERT INTO messages (mid, text, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [event.mid, event.text, event.sentAt]);
    }
    return event.type === "items" ? saveItems(client, event.senderId, event.mid, event.items) : { runs: [], replies: [] };
  });
}

async function saveItems(client: pg.PoolClient, to: string, mid: string, items: IncomingItem[]) {
  const runs: Run[] = [];
  const replies: Reply[] = [];
  if (items.length === 0) {
    replies.push({ key: `unreadable:${mid}`, to, text: "I can't read that kind of message. Share a reel or post, or send its link." });
  }
  const waiting: Run[] = [];
  // One fixed order, so two messages with the same reels cannot deadlock.
  for (const item of items.toSorted((a, b) => (a.contentKey < b.contentKey ? -1 : 1))) {
    const stored = await saveItem(client, item);
    if (stored.status === "received") waiting.push({ itemId: stored.id, attempt: stored.attempt });
    if (stored.status === "ready" && isSentAgain(item, stored)) {
      replies.push({ key: `already:${mid}:${stored.id}`, to, text: `Already saved: ${titleOf(stored)}` });
    }
  }
  for (const run of waiting) {
    if (await admitRun(client, run.itemId, run.attempt)) runs.push(run);
  }
  if (runs.length < waiting.length) {
    replies.push({ key: `queued:${mid}`, to, text: "Saved. Today's limit is used up, so I'll read it tomorrow." });
  }
  return { runs, replies };
}

/** Returns the item as it now stands: new, already there, or put back to `received` because it had failed. */
async function saveItem(client: pg.PoolClient, item: IncomingItem): Promise<StoredItem> {
  const columns = "id, mid, sent_at, status, attempt, caption, analysis->>'title' AS title";
  const values = [item.mid, item.attachmentIndex, item.contentKey, item.kind, item.sourceUrl, item.caption, item.sentAt];
  const inserted = await client.query<StoredItem>(
    `INSERT INTO items (mid, attachment_index, content_key, kind, source_url, caption, sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING ${columns}`, values);
  if (inserted.rows[0]) return inserted.rows[0];

  const existing = await client.query<StoredItem>(
    `SELECT ${columns} FROM items WHERE content_key = $1 OR (mid = $2 AND attachment_index = $3)
     ORDER BY content_key = $1 DESC LIMIT 1 FOR UPDATE`, [item.contentKey, item.mid, item.attachmentIndex]);
  const stored = existing.rows[0];
  // It was unsent a moment ago. Failing makes Meta deliver this one again, and then it is saved as new.
  if (!stored) throw new Error("item_vanished");
  if (stored.status !== "failed" || !isSentAgain(item, stored)) return stored;

  // The new message takes the item over: its media address is fresh, and unsending the old one must not delete it.
  const retried = await client.query<StoredItem>(
    `UPDATE items SET status = 'received', attempt = attempt + 1, error_code = NULL, updated_at = now(),
       mid = $1, attachment_index = $2, kind = $4, source_url = coalesce($5, source_url), caption = coalesce($6, caption), sent_at = $7
     WHERE content_key = $3 RETURNING ${columns}`, values);
  if (!retried.rows[0]) throw new Error("item_vanished");
  return retried.rows[0];
}

/** A newer message with the same reel. An equal or older one is only a late redelivery and changes nothing. */
function isSentAgain(item: IncomingItem, stored: StoredItem): boolean {
  return item.mid !== stored.mid && item.sentAt > stored.sent_at;
}

function titleOf(stored: StoredItem): string {
  const title = (stored.title ?? stored.caption ?? "").replace(/\s+/g, " ").trim();
  return title ? title.slice(0, 120) : "that one";
}

async function startAll(runs: Run[], start: StartRun): Promise<void> {
  const results = await Promise.allSettled(runs.map(({ itemId, attempt }) => start(itemId, attempt)));
  const failed = runs.filter((_, index) => results[index]?.status === "rejected");
  for (const run of failed) console.error("start_failed", run.itemId);
  if (failed.length > 0) throw new Error("start_failed");
}
