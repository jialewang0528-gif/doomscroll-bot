import type pg from "pg";
import { readsPages } from "../config.ts";
import { db } from "../db.ts";
import type { IncomingEvent } from "../types.ts";
import type { Run } from "./cap.ts";
import { hasLink, hasPairingCode, isMoreThanSmallTalk } from "./chat.ts";
import { within } from "./deadline.ts";
import { changeInbox } from "./inbox.ts";
import { saveItems, unsendItems, type Line } from "./items.ts";
import { safeCode } from "./safe-code.ts";

export type Reply = Line & { to: string };
export type StartRun = (itemId: string, attempt: number) => Promise<void>;

/** `complete` comes later than the replies. It means every event is saved and started. Anything less has to be delivered again. */
export type Received = { replies: Reply[]; complete: Promise<boolean> };

type Saved = { runs: Run[]; replies: Line[]; complete: boolean };
type TextEvent = Extract<IncomingEvent, { type: "text" }>;

const SPLIT_FOR_MS = 2500;

/**
 * Replies are returned, not sent, because they must never delay the answer to Meta. They are returned even when
 * something else in the delivery failed: each has its own key, so the redelivery cannot send it twice.
 */
export async function receive(events: IncomingEvent[], start: StartRun): Promise<Received> {
  const codes = events.filter((event) => event.type === "text" && hasPairingCode(event.text));
  if (codes[0]) await db().query("INSERT INTO owner (sender_id) VALUES ($1) ON CONFLICT DO NOTHING", [codes[0].senderId]);
  const owner = await ownerId();
  if (!owner || !events.some((event) => event.senderId === owner)) {
    if (events.length > 0) console.warn(owner ? "webhook_not_from_owner" : "webhook_not_paired");
    return { replies: [], complete: Promise.resolve(true) };
  }
  // The code itself is never stored, even when the owner repeats it.
  const mine = events.filter((event) => event.senderId === owner && !codes.includes(event));
  const saved = await saveOrSplit(mine, Date.now() + SPLIT_FOR_MS);
  const started = startAll(saved.runs, start);
  if (codes.some((event) => event.senderId === owner)) {
    // One per pairing, not one ever: after unpairing, the new owner has to hear it too.
    const { rows } = await db().query<{ since: string }>("SELECT floor(extract(epoch FROM paired_at) * 1000)::text AS since FROM owner");
    saved.replies.push({ key: `paired:${rows[0]?.since}`, text: "Paired. Share a reel with me and I'll read it for Claude." });
  }
  return { replies: saved.replies.map((reply) => ({ ...reply, to: owner })), complete: started.then((all) => all && saved.complete) };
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
  } catch (error) {
    if (events.length === 1 || Date.now() > until) {
      console.error("receive_not_saved", safeCode(error));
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
  const unsentNow = events.filter((event) => event.type === "deleted").map((event) => event.mid);
  await client.query("INSERT INTO deleted_mids (mid) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [unsentNow]);
  await client.query("DELETE FROM messages WHERE mid = ANY($1)", [unsentNow]);
  await unsendItems(client, unsentNow);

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
    { key: `unreadable:${event.mid}`, text: "I can't read that kind of message. Share the reel or post itself from Instagram." }));
  const answers = await answerTexts(client, kept.filter((event) => event.type === "text"));
  return { runs: saved.runs, replies: [...unreadable, ...answers, ...saved.replies], complete: true };
}

/**
 * Silence looks broken after a link, or after a sentence that belongs to no reel. The line fits notes and questions
 * alike, because telling them apart goes wrong in every language, and it is sent at most once an hour.
 * Words sent near a reel are a note, also when there is a link in them.
 */
async function answerTexts(client: pg.PoolClient, texts: TextEvent[]): Promise<Line[]> {
  const { rows } = await client.query<{ place: number; told: boolean }>(
    `SELECT said.place::int - 1 AS place,
       EXISTS (SELECT 1 FROM replies WHERE starts_with(reply_key, 'note:') AND claimed_at > now() - interval '1 hour') AS told
     FROM unnest($1::timestamptz[]) WITH ORDINALITY AS said (at, place)
     WHERE NOT EXISTS (SELECT 1 FROM item_messages WHERE sent_at BETWEEN said.at - interval '2 minutes' AND said.at + interval '2 minutes')`,
    [texts.map((event) => event.sentAt)]);
  const alone = new Set(rows.map(({ place }) => texts[place]!));
  const links = texts.filter((event) => hasLink(event.text) && (alone.has(event) || event.text.split(/\s+/).every(hasLink))).map((event) => (
    { key: `link:${event.mid}`, text: "I can only read reels and posts shared inside Instagram." }));
  // Asked to paste a link, he may paste one of a kind that names no post. That always gets an answer.
  if (readsPages()) {
    for (const event of texts.filter(({ text }) => /instagram\.com\//i.test(text))) {
      const line = { key: `link:${event.mid}`, text: "I can't open that kind of Instagram link. Paste one with /p/ or /reel/ in it." };
      const at = links.findIndex(({ key }) => key === line.key);
      links.splice(at < 0 ? links.length : at, at < 0 ? 0 : 1, line);
    }
  }
  const sentences = [...alone].filter((event) => !hasLink(event.text) && isMoreThanSmallTalk(event.text));
  if (sentences.length === 0 || rows[0]?.told) return links;
  const first = new Date(Math.min(...sentences.map((event) => event.sentAt.getTime())));
  return [...links, { key: `note:${first.toISOString().slice(0, 13)}`, text: "I only save reels. Ask Claude about them, or add a note within 2 minutes of sending one." }];
}

/** Tries every run, whatever happens to the others. Repeating a start is safe, so an unclear one counts as failed. */
export async function startAll(runs: Run[], start: StartRun): Promise<boolean> {
  const started = await Promise.all(runs.map(({ itemId, attempt }) => within(10_000, start(itemId, attempt)).then(() => true, (error: unknown) => {
    console.error("start_failed", itemId, safeCode(error));
    return false;
  })));
  return !started.includes(false);
}
