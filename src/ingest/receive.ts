import type pg from "pg";
import { replyTitle } from "../analyze/text.ts";
import { config } from "../config.ts";
import { db } from "../db.ts";
import type { IncomingEvent, IncomingItem, ItemStatus } from "../types.ts";
import { admitRuns, type Run } from "./cap.ts";
import { within } from "./deadline.ts";
import { changeInbox } from "./inbox.ts";
import { sameSecret } from "./signature.ts";

export type Reply = { key: string; to: string; text: string };
export type StartRun = (itemId: string, attempt: number) => Promise<void>;

/** `complete` means every event is saved and started. Anything less has to be delivered again. */
export type Received = { replies: Reply[]; complete: boolean };

type Saved = { runs: Run[]; replies: Omit<Reply, "to">[]; complete: boolean };
type StoredItem = {
  id: string; mid: string; attachment_index: number; content_key: string; sent_at: Date;
  status: ItemStatus; attempt: number; partial: boolean; title: string | null; caption: string | null;
};

const STARTS_AT_ONCE = 50;
const SPLIT_FOR_MS = 2500;

/**
 * Replies are returned, not sent, because they must never delay the answer to Meta. They are returned even when
 * something else in the delivery failed: each has its own key, so the redelivery cannot send it twice.
 */
export async function receive(events: IncomingEvent[], start: StartRun): Promise<Received> {
  const codes = events.filter((event) => event.type === "text" && sameSecret(event.text, config().PAIRING_CODE));
  if (codes[0]) await db().query("INSERT INTO owner (sender_id) VALUES ($1) ON CONFLICT DO NOTHING", [codes[0].senderId]);
  const owner = await ownerId();
  // The code itself is never stored, even when the owner repeats it.
  const mine = events.filter((event) => event.senderId === owner && !codes.includes(event));
  const saved = await saveOrSplit(mine, Date.now() + SPLIT_FOR_MS);
  const started = await startAll(saved.runs, start);
  if (codes.some((event) => event.senderId === owner)) {
    saved.replies.push({ key: "paired", text: "Paired. Share a reel with me and I'll read it for Claude." });
  }
  return { replies: owner ? saved.replies.map((reply) => ({ ...reply, to: owner })) : [], complete: saved.complete && started };
}

export async function ownerId(): Promise<string | null> {
  const { rows } = await db().query<{ sender_id: string }>("SELECT sender_id FROM owner");
  return rows[0]?.sender_id ?? null;
}

/** Everything in one go. If that fails, halves are tried, so one event that cannot be saved does not hold up the rest. */
async function saveOrSplit(events: IncomingEvent[], until: number): Promise<Saved> {
  if (events.length === 0) return { runs: [], replies: [], complete: true };
  try {
    return await changeInbox((client) => save(client, events));
  } catch {
    if (events.length === 1 || Date.now() > until) {
      console.error("receive_not_saved");
      return { runs: [], replies: [], complete: false };
    }
    const half = Math.ceil(events.length / 2);
    const first = await saveOrSplit(events.slice(0, half), until);
    const second = await saveOrSplit(events.slice(half), until);
    return {
      runs: [...first.runs, ...second.runs], replies: [...first.replies, ...second.replies],
      complete: first.complete && second.complete,
    };
  }
}

/** Unsends go first and are remembered, so they win whatever order Meta delivers in. */
async function save(client: pg.PoolClient, events: IncomingEvent[]): Promise<Saved> {
  await unsend(client, events.filter((event) => event.type === "deleted").map((event) => event.mid));
  const gone = await client.query<{ mid: string }>("SELECT mid FROM deleted_mids WHERE mid = ANY($1)", [events.map((event) => event.mid)]);
  const unsent = new Set(gone.rows.map((row) => row.mid));
  const kept = events.filter((event) => event.type !== "deleted").filter((event) => !unsent.has(event.mid));

  const typed = kept.filter((event) => event.text !== null);
  await client.query(
    `INSERT INTO messages (mid, text, sent_at) SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[]) ON CONFLICT DO NOTHING`,
    [typed.map((event) => event.mid), typed.map((event) => event.text), typed.map((event) => event.sentAt)]);

  const shared = kept.filter((event) => event.type === "items");
  const saved = await saveItems(client, shared.flatMap((event) => event.items));
  const unreadable = shared.filter((event) => event.items.length === 0).map((event) => (
    { key: `unreadable:${event.mid}`, text: "I can't read that kind of message. Share a reel or post, or send its link." }));
  return { runs: saved.runs, replies: [...unreadable, ...saved.replies], complete: true };
}

/** Any stored video becomes unreferenced here, which is what makes the daily job delete it. */
async function unsend(client: pg.PoolClient, mids: string[]): Promise<void> {
  await client.query("INSERT INTO deleted_mids (mid) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [mids]);
  await client.query("DELETE FROM items WHERE mid = ANY($1)", [mids]);
  await client.query("DELETE FROM messages WHERE mid = ANY($1)", [mids]);
}

async function saveItems(client: pg.PoolClient, items: IncomingItem[]): Promise<Pick<Saved, "runs" | "replies">> {
  if (items.length === 0) return { runs: [], replies: [] };
  const oldestFirst = items.toSorted((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
  const find = await insertAndFind(client, oldestFirst);
  const replies: Saved["replies"] = [];
  const retries: IncomingItem[] = [];
  for (const item of oldestFirst) {
    const stored = find(item);
    if (!isSentAgain(item, stored)) continue;
    if (stored.status === "failed" || (stored.status === "ready" && stored.partial && hasMedia(item))) {
      retries.push(item);
      Object.assign(stored, { status: "received", attempt: stored.attempt + 1, mid: item.mid, sent_at: item.sentAt });
    } else if (stored.status === "ready") {
      replies.push({ key: `already:${item.mid}:${stored.id}`, text: alreadySaved(stored) });
    }
  }
  await retry(client, retries);

  const waiting = new Map(oldestFirst.map(find).filter((stored) => stored.status === "received").map((stored) => [stored.id, stored]));
  const runs = await admitRuns(client, [...waiting.values()].map(({ id, attempt }) => ({ itemId: id, attempt })));
  for (const run of runs) waiting.delete(run.itemId);
  const queued = new Set(oldestFirst.filter((item) => waiting.has(find(item).id)).map((item) => item.mid));
  for (const mid of queued) {
    replies.push({ key: `queued:${mid}`, text: "Saved, but I've hit today's limit. I'll read it when the limit resets, so no need to resend." });
  }
  return { runs, replies };
}

const NEW_ITEMS = "unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])";

function columnsOf(items: IncomingItem[]) {
  return [
    items.map((item) => item.mid), items.map((item) => item.attachmentIndex), items.map((item) => item.contentKey), items.map((item) => item.kind),
    items.map((item) => item.sourceUrl), items.map((item) => item.caption), items.map((item) => item.sentAt),
  ];
}

/** Saves what is new and returns a way to look up the row each item now belongs to. */
async function insertAndFind(client: pg.PoolClient, items: IncomingItem[]): Promise<(item: IncomingItem) => StoredItem> {
  await client.query(
    `INSERT INTO items (mid, attachment_index, content_key, kind, source_url, caption, sent_at)
     SELECT * FROM ${NEW_ITEMS} ON CONFLICT DO NOTHING`, columnsOf(items));
  // Locked, so a run cannot finish between this look and the retry below.
  const { rows } = await client.query<StoredItem>(
    `SELECT id, mid, attachment_index, content_key, sent_at, status, attempt, partial, caption, analysis->>'title' AS title
     FROM items WHERE content_key = ANY($1) OR mid = ANY($2) FOR UPDATE`,
    [items.map((item) => item.contentKey), items.map((item) => item.mid)]);
  return (item) => {
    const stored = rows.find((row) => row.content_key === item.contentKey)
      ?? rows.find((row) => row.mid === item.mid && row.attachment_index === item.attachmentIndex);
    if (!stored) throw new Error("item_vanished");
    return stored;
  };
}

/** The new message takes the item over: its media address is fresh, and unsending the old one must not delete it. */
async function retry(client: pg.PoolClient, items: IncomingItem[]): Promise<void> {
  await client.query(
    `UPDATE items SET status = 'received', attempt = attempt + 1, error_code = NULL, updated_at = now(), mid = new.mid,
       attachment_index = new.attachment_index, kind = new.kind, source_url = coalesce(new.source_url, items.source_url),
       caption = coalesce(new.caption, items.caption), sent_at = new.sent_at
     FROM ${NEW_ITEMS} AS new (mid, attachment_index, content_key, kind, source_url, caption, sent_at)
     WHERE items.content_key = new.content_key`, columnsOf(items));
}

/** A newer message with the same reel. An equal or older one is only a late redelivery and changes nothing. */
function isSentAgain(item: IncomingItem, stored: StoredItem): boolean {
  return item.mid !== stored.mid && item.sentAt > stored.sent_at;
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

/** Tries every run, whatever happens to the others. Repeating a start is safe, so an unclear one counts as failed. */
export async function startAll(runs: Run[], start: StartRun): Promise<boolean> {
  let allStarted = true;
  for (let from = 0; from < runs.length; from += STARTS_AT_ONCE) {
    await Promise.all(runs.slice(from, from + STARTS_AT_ONCE).map(async ({ itemId, attempt }) => {
      await within(10_000, start(itemId, attempt)).catch(() => {
        allStarted = false;
        console.error("start_failed", itemId);
      });
    }));
  }
  return allStarted;
}
