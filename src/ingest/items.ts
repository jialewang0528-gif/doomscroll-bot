import type pg from "pg";
import { replyTitle } from "../analyze/text.ts";
import type { IncomingItem, ItemStatus } from "../types.ts";
import { admitRuns, type Run } from "./cap.ts";
import { limitReply } from "./chat.ts";

export type Line = { key: string; text: string };

type StoredItem = { id: string; content_key: string; status: ItemStatus; attempt: number; partial: boolean; title: string | null; caption: string | null };
type Found = { fresh: IncomingItem[]; find: (item: IncomingItem) => StoredItem };

const NEW_ITEMS = `unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])
  AS new (mid, attachment_index, content_key, kind, source_url, caption, sent_at)`;

/** Saves the items of one delivery and says which runs to start and what to reply. The caller holds the inbox lock. */
export async function saveItems(client: pg.PoolClient, items: IncomingItem[]): Promise<{ runs: Run[]; replies: Line[] }> {
  const oldestFirst = items.toSorted((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
  const { fresh, find } = await saveCopies(client, oldestFirst);
  const replies: Line[] = [];
  const retries: IncomingItem[] = [];
  for (const item of fresh) {
    const stored = find(item);
    if (stored.status === "failed" || (stored.status === "ready" && stored.partial && hasMedia(item))) {
      retries.push(item);
      Object.assign(stored, { status: "received", attempt: stored.attempt + 1 });
    } else if (stored.status === "ready") {
      replies.push({ key: `already:${item.mid}:${stored.id}`, text: alreadySaved(stored) });
    }
  }
  await retry(client, retries);
  await followNewestCopy(client, fresh.map((item) => find(item).id));

  const waiting = new Map(oldestFirst.map(find).filter((stored) => stored.status === "received").map((stored) => [stored.id, stored]));
  const runs = await admitRuns(client, [...waiting.values()].map(({ id, attempt }) => ({ itemId: id, attempt })));
  if (runs.length < waiting.size) {
    const now = new Date();
    replies.push({ key: `limit:${now.toISOString().slice(0, 10)}`, text: limitReply(now) });
  }
  return { runs, replies };
}

/** Forgets the messages, and every item that no other message still carries. */
export async function unsendItems(client: pg.PoolClient, mids: string[]): Promise<void> {
  const { rows } = await client.query<{ item_id: string }>("DELETE FROM item_messages WHERE mid = ANY($1) RETURNING item_id", [mids]);
  const ids = rows.map((row) => row.item_id);
  await client.query("DELETE FROM items WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM item_messages WHERE item_id = items.id)", [ids]);
  await followNewestCopy(client, ids);
}

/** A copy is fresh when its place in its message is not recorded yet. Anything else is Meta delivering it again. */
async function saveCopies(client: pg.PoolClient, items: IncomingItem[]): Promise<Found> {
  const placeOf = (mid: string, index: number) => `${index}:${mid}`;
  const known = await client.query<{ mid: string; attachment_index: number; item_id: string }>(
    "SELECT mid, attachment_index, item_id FROM item_messages WHERE mid = ANY($1)", [items.map((item) => item.mid)]);
  const ids = new Map(known.rows.map((row) => [placeOf(row.mid, row.attachment_index), row.item_id]));
  const fresh = items.filter((item) => !ids.has(placeOf(item.mid, item.attachmentIndex)));
  await client.query(
    `INSERT INTO items (mid, attachment_index, content_key, kind, source_url, caption, sent_at) SELECT * FROM ${NEW_ITEMS} ON CONFLICT DO NOTHING`,
    columnsOf(fresh));
  await client.query(
    `INSERT INTO item_messages (mid, attachment_index, item_id, sent_at)
     SELECT new.mid, new.attachment_index, items.id, new.sent_at FROM ${NEW_ITEMS} JOIN items USING (content_key) ON CONFLICT DO NOTHING`,
    columnsOf(fresh));
  const { rows } = await client.query<StoredItem>(
    `SELECT id, content_key, status, attempt, partial, caption, analysis->>'title' AS title FROM items WHERE id = ANY($1) OR content_key = ANY($2)`,
    [[...ids.values()], fresh.map((item) => item.contentKey)]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byKey = new Map(rows.map((row) => [row.content_key, row]));
  return {
    fresh,
    find: (item) => {
      const id = ids.get(placeOf(item.mid, item.attachmentIndex));
      const stored = id ? byId.get(id) : byKey.get(item.contentKey);
      if (!stored) throw new Error("item_vanished");
      return stored;
    },
  };
}

function columnsOf(items: IncomingItem[]) {
  return [
    items.map((item) => item.mid), items.map((item) => item.attachmentIndex), items.map((item) => item.contentKey), items.map((item) => item.kind),
    items.map((item) => item.sourceUrl), items.map((item) => item.caption), items.map((item) => item.sentAt),
  ];
}

/** The new copy's media address is fresh, and the old one has usually stopped working. */
async function retry(client: pg.PoolClient, items: IncomingItem[]): Promise<void> {
  await client.query(
    `UPDATE items SET status = 'received', attempt = attempt + 1, error_code = NULL, kind = new.kind,
       source_url = coalesce(new.source_url, items.source_url), caption = coalesce(new.caption, items.caption)
     FROM ${NEW_ITEMS} WHERE items.content_key = new.content_key`, columnsOf(items));
}

/** An item sits in time where it was last sent, and falls back when that message is unsent. */
async function followNewestCopy(client: pg.PoolClient, ids: string[]): Promise<void> {
  await client.query(
    `UPDATE items SET mid = newest.mid, attachment_index = newest.attachment_index, sent_at = newest.sent_at
     FROM (SELECT DISTINCT ON (item_id) * FROM item_messages WHERE item_id = ANY($1) ORDER BY item_id, sent_at DESC, mid DESC) newest
     WHERE items.id = newest.item_id AND items.mid <> newest.mid`, [ids]);
}

/** An `ig:` key means all we got is a page on instagram.com, which is never fetched, so trying again cannot help. */
function hasMedia(item: IncomingItem): boolean {
  return item.sourceUrl !== null && !item.contentKey.startsWith("ig:");
}

function alreadySaved(stored: StoredItem): string {
  const title = replyTitle(stored.title ?? stored.caption ?? "");
  return stored.partial
    ? `Already saved, but only from its caption: ${title}. Send a screen recording for the rest.`
    : `Already saved: ${title}. Ask Claude about it.`;
}
