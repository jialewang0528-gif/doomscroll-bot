import type pg from "pg";
import { captionAsAnalysis } from "../analyze/gemini.ts";
import { replyTitle } from "../analyze/text.ts";
import { readsPages } from "../config.ts";
import type { IncomingItem, ItemStatus } from "../types.ts";
import { admitRuns, type Run } from "./cap.ts";
import { limitReply } from "./chat.ts";
import { replyText } from "../../workflows/reasons.ts";

export type Line = { key: string; text: string };

/** `title` is there as soon as the item has been read, which is also when he was answered. */
type StoredItem = { id: string; content_key: string; status: ItemStatus; attempt: number; partial: boolean; error_code: string | null; title: string | null };
type Found = {
  find: (item: IncomingItem) => StoredItem;
  /** The first time this copy is seen. Anything else is Meta delivering it again. */
  isFresh: (item: IncomingItem) => boolean;
  /** A copy that was seen before, and that has "Already saved" coming. */
  isOwed: (item: IncomingItem) => boolean;
};

const NEW_ITEMS = `unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])
  AS new (mid, attachment_index, content_key, kind, source_url, caption, sent_at)`;

/** Saves the items of one delivery and says which runs to start and what to reply. The caller holds the inbox lock. */
export async function saveItems(client: pg.PoolClient, items: IncomingItem[]): Promise<{ runs: Run[]; replies: Line[] }> {
  const oldestFirst = items.toSorted((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
  const { find, isFresh, isOwed } = await saveCopies(client, oldestFirst);
  const again: IncomingItem[] = [];
  const already: IncomingItem[] = [];
  for (const item of oldestFirst) {
    const stored = find(item);
    if (isFresh(item) && (stored.status === "failed" || (missesMore(stored) && hasMedia(item)))) {
      again.push(item);
      Object.assign(stored, { status: "received", attempt: stored.attempt + 1, partial: false, title: null });
    } else if ((isFresh(item) || isOwed(item)) && stored.title !== null) already.push(item);
  }
  await startNewRound(client, again);
  await freshenWaiting(client, oldestFirst.filter((item) => isFresh(item) && !again.includes(item) && hasMedia(item) && find(item).status === "received"));
  await client.query(
    `UPDATE item_messages AS copy SET already_saved = true FROM unnest($1::text[], $2::int[]) AS owed (mid, attachment_index)
     WHERE (copy.mid, copy.attachment_index) = (owed.mid, owed.attachment_index)`,
    [already.map((item) => item.mid), already.map((item) => item.attachmentIndex)]);
  await followNewestCopy(client, oldestFirst.map((item) => find(item).id));
  const replies: Line[] = already.map((item) => ({ key: `already:${item.mid}:${find(item).id}`, text: alreadySaved(find(item)) }));

  const waiting = new Map(oldestFirst.map(find).filter((stored) => stored.status === "received").map((stored) => [stored.id, stored]));
  const runs = await admitRuns(client, [...waiting.values()].map(({ id, attempt }) => ({ itemId: id, attempt })));
  if (runs.length < waiting.size) {
    const now = new Date();
    replies.push({ key: `limit:${now.toISOString().slice(0, 10)}`, text: limitReply(now) });
  }
  // With its public page there is more to come, so he hears about it after the reading.
  const pages = readsPages() ? [] : runs.map(({ itemId }) => itemId).filter((id) => waiting.get(id)!.content_key.startsWith(PAGE_ONLY));
  if (pages.length > 0) replies.push(...(await answerPages(client, pages)));
  return { runs, replies };
}

/**
 * Of a page only the caption can ever be had, and that is saved now. So he hears it now, and not after the reading. The
 * key is that of the run's own answer: whichever comes first is the only one, and the run makes up for a lost one.
 */
async function answerPages(client: pg.PoolClient, ids: string[]): Promise<Line[]> {
  const { rows } = await client.query<{ id: string; round: number; kind: IncomingItem["kind"]; caption: string | null }>(
    "SELECT id, round, kind, caption FROM items WHERE id = ANY($1)", [ids]);
  return rows.map(({ id, round, kind, caption }) => ({
    key: `item:${id}:${round}`,
    text: replyText({ failed: !caption?.trim(), title: captionAsAnalysis(caption ?? "").title, why: kind === "link" ? "link" : "page" }),
  }));
}

/** Forgets the messages, and every item that no other message still carries. */
export async function unsendItems(client: pg.PoolClient, mids: string[]): Promise<void> {
  const { rows } = await client.query<{ item_id: string }>("DELETE FROM item_messages WHERE mid = ANY($1) RETURNING item_id", [mids]);
  const ids = rows.map((row) => row.item_id);
  await client.query("DELETE FROM items WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM item_messages WHERE item_id = items.id)", [ids]);
  await followNewestCopy(client, ids);
}

/** Records every copy that is new, and an item for it unless another copy already brought the same reel. */
async function saveCopies(client: pg.PoolClient, items: IncomingItem[]): Promise<Found> {
  const placeOf = (mid: string, index: number) => `${index}:${mid}`;
  const known = await client.query<{ mid: string; attachment_index: number; item_id: string; already_saved: boolean }>(
    "SELECT mid, attachment_index, item_id, already_saved FROM item_messages WHERE mid = ANY($1)", [items.map((item) => item.mid)]);
  const seen = new Map(known.rows.map((row) => [placeOf(row.mid, row.attachment_index), row]));
  const seenAs = (item: IncomingItem) => seen.get(placeOf(item.mid, item.attachmentIndex));
  const fresh = items.filter((item) => !seenAs(item));
  await client.query(
    `INSERT INTO items (mid, attachment_index, content_key, kind, source_url, caption, sent_at) SELECT * FROM ${NEW_ITEMS} ON CONFLICT DO NOTHING`,
    columnsOf(fresh));
  await client.query(
    `INSERT INTO item_messages (mid, attachment_index, item_id, sent_at)
     SELECT new.mid, new.attachment_index, items.id, new.sent_at FROM ${NEW_ITEMS} JOIN items USING (content_key) ON CONFLICT DO NOTHING`,
    columnsOf(fresh));
  const { rows } = await client.query<StoredItem>(
    `SELECT id, content_key, status, attempt, partial, error_code, analysis->>'title' AS title FROM items WHERE id = ANY($1) OR content_key = ANY($2)`,
    [known.rows.map((row) => row.item_id), fresh.map((item) => item.contentKey)]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byKey = new Map(rows.map((row) => [row.content_key, row]));
  return {
    isFresh: (item) => !seenAs(item),
    isOwed: (item) => seenAs(item)?.already_saved === true,
    find: (item) => {
      const id = seenAs(item)?.item_id;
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

/**
 * He sent the reel again and it is worth reading again: the new copy's media address is fresh, and the old one has
 * usually stopped working. Everything from the round before is cleared. A run that is still busy with it stops by
 * itself, because it may only write under its own attempt number.
 */
async function startNewRound(client: pg.PoolClient, items: IncomingItem[]): Promise<void> {
  await client.query(
    `UPDATE items SET status = 'received', attempt = attempt + 1, round = round + 1, error_code = NULL, kind = new.kind,
       analysis = NULL, research = NULL, partial = false, search_text = '',
       source_url = coalesce(new.source_url, items.source_url), caption = coalesce(new.caption, items.caption)
     FROM ${NEW_ITEMS} WHERE items.content_key = new.content_key`, columnsOf(items));
}

/** A reel can wait a day for the limit, and media addresses stop working. So a newer copy's address is used. */
async function freshenWaiting(client: pg.PoolClient, items: IncomingItem[]): Promise<void> {
  const newest = [...new Map(items.map((item) => [item.contentKey, item])).values()];
  await client.query(
    `UPDATE items SET kind = new.kind, source_url = new.source_url, caption = coalesce(new.caption, items.caption)
     FROM ${NEW_ITEMS} WHERE items.content_key = new.content_key AND items.status = 'received'`, columnsOf(newest));
}

/** An item sits in time where it was last sent, and falls back when that message is unsent. */
async function followNewestCopy(client: pg.PoolClient, ids: string[]): Promise<void> {
  await client.query(
    `UPDATE items SET mid = newest.mid, attachment_index = newest.attachment_index, sent_at = newest.sent_at
     FROM (SELECT DISTINCT ON (item_id) * FROM item_messages WHERE item_id = ANY($1) ORDER BY item_id, sent_at DESC, mid DESC) newest
     WHERE items.id = newest.item_id AND items.mid <> newest.mid`, [ids]);
}

/** Read, but not all of it. A post that arrives as one image or without its video will arrive that way again. */
function missesMore(stored: StoredItem): boolean {
  return stored.partial && stored.error_code !== "one_image" && stored.error_code !== "cover";
}

/** Such a key means all we got is a page on instagram.com. If that may not be opened, trying again cannot help. */
const PAGE_ONLY = "ig:";
function hasMedia(item: IncomingItem): boolean {
  return item.sourceUrl !== null && (readsPages() || !item.contentKey.startsWith(PAGE_ONLY));
}

function alreadySaved(stored: StoredItem): string {
  const title = replyTitle(stored.title ?? "");
  return missesMore(stored)
    ? `Already saved, but only from its caption: ${title}. Send a screen recording for the rest.`
    : `Already saved: ${title}. Ask Claude about it.`;
}
