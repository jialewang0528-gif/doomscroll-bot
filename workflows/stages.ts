import type pg from "pg";
import * as z from "zod";
import { captionAsAnalysis, readCaption, readMedia, readSlides } from "../src/analyze/gemini.ts";
import { replyTitle, storable } from "../src/analyze/text.ts";
import { readsPages } from "../src/config.ts";
import { db, inTransaction } from "../src/db.ts";
import { changeInbox } from "../src/ingest/inbox.ts";
import { sendReply } from "../src/instagram/send.ts";
import { Failure } from "../src/media/failure.ts";
import { classifyUrl, fetchMedia } from "../src/media/fetch.ts";
import { fetchPost, readPage } from "../src/media/page.ts";
import { deleteVideo, loadVideo, saveVideo, videoPath } from "../src/media/store.ts";
import { findAll, howToUseGap, notChecked, targetsIn, writeHowToUse, type Finding } from "../src/research/research.ts";
import { Analysis, Research, type ErrorCode, type IncomingItem, type ItemStatus } from "../src/types.ts";
import { replyText, type Ending } from "./reasons.ts";
import type { Failed } from "./schedule.ts";

export type Outcome<T> = { result: T } | { failed: Failed };

/** `why` says what is missing. Not saved and no reason means this run no longer owns the item. */
export type Reading = { saved: boolean; why: ErrorCode | null };
const NOT_MINE: Reading = { saved: false, why: null };
const COMPLETE: Reading = { saved: true, why: null };

/** Errors from Postgres and from our own bugs carry details, so only a code leaves this file. */
export function asFailure(error: unknown): Failure {
  if (error instanceof Failure) return error;
  const badData = error instanceof Error && "code" in error && /^(22|23|42)/.test(String(error.code));
  const ourBug = error instanceof TypeError || error instanceof z.ZodError;
  return badData || ourBug ? new Failure("internal_error", "again") : new Failure("database_unreachable", "wait");
}

/** Makes one try. A failure is returned, not thrown, so that the workflow can count it by its kind. */
export async function tryOnce<T>(stage: string, itemId: string, work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { result: await work() };
  } catch (error) {
    const { message: code, retry, afterSeconds } = asFailure(error);
    console.warn("stage_failed", { stage, itemId, code });
    return { failed: { code, retry, afterSeconds } };
  }
}

const MINE = "id = $1 AND attempt = $2 AND status = 'processing'";

type Work = {
  kind: IncomingItem["kind"]; sourceUrl: string | null; caption: string | null; partial: boolean; analysis: Analysis | null; research: Research | null;
};
const WORK = `kind, source_url AS "sourceUrl", caption, partial, analysis, research`;

/**
 * Takes the item for this attempt. The video's path is recorded before the video exists, so a crash can never
 * leave one that nothing points to. A reading that a dead run left behind is still there, and is kept.
 */
async function begin(itemId: string, attempt: number): Promise<Work | null> {
  const { rows } = await db().query<Work>(
    `UPDATE items SET status = 'processing', updated_at = now(), blob_path = $3
     WHERE id = $1 AND attempt = $2 AND status IN ('received', 'processing') RETURNING ${WORK}`,
    [itemId, attempt, videoPath(itemId, attempt)],
  );
  return rows[0] ?? null;
}

/** Loads the item if this run still owns it, and marks it as alive so the daily job does not call it stuck. */
async function loadMine(itemId: string, attempt: number): Promise<Work | null> {
  const { rows } = await db().query<Work>(`UPDATE items SET updated_at = now() WHERE ${MINE} RETURNING ${WORK}`, [itemId, attempt]);
  return rows[0] ?? null;
}

/**
 * `why` says what is missing, or is null for all of it. It stays in the row, so an answer that is sent later is right
 * too. The reel can be searched from here on. Returns false if this run no longer owns the item, and then nothing was
 * written. Google has been paid by now, so a database that is away counts as a paid try and not as an outage.
 */
async function saveReading(itemId: string, attempt: number, item: Work, analysis: Analysis, why: ErrorCode | null): Promise<boolean> {
  const { rowCount } = await db().query(
    `UPDATE items SET analysis = $3, partial = $4, error_code = $5, search_text = $6, updated_at = now() WHERE ${MINE}`,
    [itemId, attempt, JSON.stringify(analysis), why !== null, why, searchText(analysis, item.caption, null)],
  ).catch(() => { throw new Failure("reading_not_saved", "again"); });
  return rowCount === 1;
}

async function saveResearch(itemId: string, attempt: number, { analysis, caption }: Work, research: Research): Promise<void> {
  await db().query(`UPDATE items SET research = $3, search_text = $4, updated_at = now() WHERE ${MINE}`,
    [itemId, attempt, JSON.stringify(research), searchText(analysis!, caption, research)]);
}

/** Reads the video while a copy is being saved. The copy is only for retries, because Meta's address stops working. */
export async function readVideo(itemId: string, attempt: number, firstTry: boolean): Promise<Reading> {
  const item = await begin(itemId, attempt);
  if (!item) return NOT_MINE;
  if (item.analysis) return COMPLETE;
  const onlyLink: Reading = { saved: false, why: item.kind === "link" && !readsPages() ? "link" : "page" };
  if (!item.sourceUrl) return onlyLink;
  if (readsPages() && classifyUrl(item.sourceUrl) === "page") return (await fewTries(() => readPost(itemId, attempt, item, item.sourceUrl!))) ?? onlyLink;
  if (readsPages() && item.kind === "ig_post" && (await joinWholePost(itemId, item.caption))) return NOT_MINE;
  const path = videoPath(itemId, attempt);
  const copy = firstTry ? null : await loadVideo(path).catch(() => null);
  const media = copy ?? (await fetchMedia(item.sourceUrl));
  if (!media) return onlyLink;
  const saved = copy ? null : saveVideo(path, media).catch(() => console.warn("video_not_saved", { itemId }));
  try {
    const analysis = await readMedia(media, item.caption);
    // Instagram may pass on a post with several slides as a single image, and nothing in the message says so.
    const maybeMore = item.kind === "ig_post" && media.type.startsWith("image/");
    const mine = await saveReading(itemId, attempt, item, analysis, maybeMore ? "one_image" : null);
    return mine ? COMPLETE : NOT_MINE;
  } finally {
    await saved;
  }
}

/** Every try opens the page again, so an outage is not waited for: he gets the caption after three tries at most. */
async function fewTries<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Failure && error.retry === "wait") throw new Failure(error.message, "again", error.afterSeconds);
    throw error;
  }
}

/** Reads a whole post from its public page. No copy is kept, because the page can be asked again. Null if it shows nothing. */
async function readPost(itemId: string, attempt: number, item: Work, pageUrl: string): Promise<Reading | null> {
  const post = await readPage(pageUrl);
  if (!post) return null;
  // A pasted link brings no caption, and it must not be lost if the reading fails.
  const caption = item.caption?.trim() ? item.caption : post.caption && storable(post.caption, 10_000);
  if (caption !== item.caption) await db().query(`UPDATE items SET caption = $3, updated_at = now() WHERE ${MINE}`, [itemId, attempt, caption]);
  const { media, incomplete } = await fetchPost(post);
  if (media.length === 0) return null;
  const analysis = await readSlides(media, caption);
  if (!(await saveReading(itemId, attempt, { ...item, caption }, analysis, incomplete ? "cover" : null))) return NOT_MINE;
  if (item.kind === "link" && post.slides.length > 1) await takeOverPicture(itemId, caption).catch(() => console.warn("first_picture_kept", { itemId }));
  return COMPLETE;
}

/*
 * A shared post brings only its first picture, so he may paste its link too, before or after. The two must end as one
 * item: the whole post. Only the caption shows that they belong together, so it must be long enough to mean something,
 * the whole one must come from a link he pasted, and there must be exactly one candidate, sent within three days of it. The messages move along, so
 * the post stays until he has unsent them all.
 */
const wordsOf = (caption: string | null) => (caption ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
type Twin = { id: string; caption: string; title: string | null; mid: string };

async function onlyTwin(client: pg.PoolClient, itemId: string, caption: string | null, where: string): Promise<Twin | null> {
  const words = wordsOf(caption);
  if (words.length < 20) return null;
  const { rows } = await client.query<Twin>(
    `SELECT id, caption, analysis->>'title' AS title, mid FROM items
     WHERE id <> $1 AND caption IS NOT NULL AND ${where}
       AND sent_at BETWEEN (SELECT sent_at FROM items WHERE id = $1) - interval '3 days' AND (SELECT sent_at FROM items WHERE id = $1) + interval '3 days'`, [itemId]);
  const same = rows.filter((row) => wordsOf(row.caption) === words);
  return same.length === 1 ? same[0]! : null;
}

async function merge(client: pg.PoolClient, from: string, into: string): Promise<void> {
  await client.query("UPDATE item_messages SET item_id = $1 WHERE item_id = $2", [into, from]);
  await client.query("DELETE FROM items WHERE id = $1", [from]);
}

/** The whole post was read. If its first picture is still being read, that run finds nothing left to do, and stays silent. */
async function takeOverPicture(itemId: string, caption: string | null): Promise<void> {
  await changeInbox(async (client) => {
    const picture = await onlyTwin(client, itemId, caption, "kind = 'ig_post' AND (error_code = 'one_image' OR analysis IS NULL AND status IN ('received', 'processing'))");
    if (picture) await merge(client, picture.id, itemId);
  });
}

/** The first picture of a post that was already read in full. Returns true if there is nothing left to read. */
async function joinWholePost(itemId: string, caption: string | null): Promise<boolean> {
  const joined = await changeInbox(async (client) => {
    const whole = await onlyTwin(client, itemId, caption, "kind = 'link' AND analysis IS NOT NULL AND (error_code IS NULL OR error_code = 'cover')");
    if (!whole) return null;
    const { rows } = await client.query<{ mid: string; owner: string }>("SELECT mid, sender_id AS owner FROM items CROSS JOIN owner WHERE id = $1", [itemId]);
    if (!rows[0]) return null;
    await merge(client, itemId, whole.id);
    return { ...rows[0], whole };
  });
  if (!joined) return false;
  await sendReply(`already:${joined.mid}:${joined.whole.id}`, joined.owner, `Already saved: ${replyTitle(joined.whole.title ?? "")}. Ask Claude about it.`)
    .catch(() => console.warn("already_not_said", { itemId }));
  return true;
}

/** Used when there is no video to read, and `why` says why not. Returns whether anything was saved. */
export async function readCaptionOnly(itemId: string, attempt: number, why: ErrorCode = "internal"): Promise<boolean> {
  const item = await loadMine(itemId, attempt);
  if (item?.analysis) return true;
  if (!item?.caption?.trim()) return false;
  return saveReading(itemId, attempt, item, await readCaption(item.caption), why);
}

/** Used when Google is down. He gets the caption as it is now, and `rereadCaption` replaces it later. */
export async function keepCaption(itemId: string, attempt: number, why: ErrorCode): Promise<boolean> {
  const item = await loadMine(itemId, attempt);
  if (item?.analysis) return true;
  if (!item?.caption?.trim()) return false;
  return saveReading(itemId, attempt, item, captionAsAnalysis(item.caption), why);
}

export async function rereadCaption(itemId: string, attempt: number, why: ErrorCode): Promise<void> {
  const item = await loadMine(itemId, attempt);
  if (item?.caption?.trim()) await saveReading(itemId, attempt, item, await readCaption(item.caption), why);
}

/** Each finding is saved as soon as it is there, so neither a retry nor a killed process pays for it twice. */
export async function research(itemId: string, attempt: number): Promise<void> {
  const item = await loadMine(itemId, attempt);
  if (!item?.analysis) return;
  let saves: Promise<unknown> = Promise.resolve();
  const save = (findings: Finding[]) => {
    const now = { findings: [...findings], howToUse: null };
    // Each save holds everything so far, so a later one makes up for one that failed.
    const next = () => saveResearch(itemId, attempt, item, now);
    saves = saves.then(next, next);
    // The failure is thrown below. Until then lookups are still running, and Node ends the server over a failure nobody has seen.
    saves.catch(() => {});
  };
  const { failure } = await findAll(item.analysis, item.caption, { known: item.research?.findings ?? [], onFound: save });
  await saves;
  if (failure) throw failure;
}

export async function explain(itemId: string, attempt: number): Promise<void> {
  const item = await loadMine(itemId, attempt);
  if (!item?.research || item.research.howToUse) return;
  const howToUse = await writeHowToUse(item.research.findings);
  if (howToUse) await saveResearch(itemId, attempt, item, { ...item.research, howToUse });
}

/** Postgres refuses a search index over 1 MB. The worst text we could build at this length makes 0.6 MB. */
const MAX_SEARCH_CHARS = 100_000;

export function searchText(analysis: Analysis, caption: string | null, found: Research | null): string {
  const names = [
    ...analysis.mentions.flatMap(({ name, urlSeen }) => [name, urlSeen ?? ""]),
    ...(found?.findings.flatMap((finding) => finding.repos.map((repo) => repo.fullName)) ?? []),
  ];
  return storable([analysis.title, analysis.summary, ...names, ...analysis.steps, analysis.onScreenText, analysis.speech, caption ?? ""].join("\n"), MAX_SEARCH_CHARS);
}

/**
 * Gives the item its ending, whatever happened before. A reading makes it ready, a caption alone makes it
 * ready but partial, and only with neither does it fail.
 */
async function settle(itemId: string, attempt: number, problem: ErrorCode): Promise<void> {
  await inTransaction(async (client) => {
    // If this server freezes here, Postgres lets go of the row by itself. For this transaction only, so it also works
    // when connections are shared between transactions.
    await client.query(`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '3s', true),
      set_config('idle_in_transaction_session_timeout', '5s', true)`);
    const { rows } = await client.query<Work & { status: ItemStatus }>(
      `SELECT status, partial, caption, analysis, research FROM items WHERE id = $1 AND attempt = $2 FOR UPDATE`, [itemId, attempt]);
    const item = rows[0];
    if (!item || item.status === "ready" || item.status === "failed") return;
    const analysis = item.analysis ?? (item.caption?.trim() ? captionAsAnalysis(item.caption) : null);
    if (!analysis) {
      await client.query("UPDATE items SET status = 'failed', error_code = $2, updated_at = now() WHERE id = $1", [itemId, problem]);
      return;
    }
    const targets = targetsIn(analysis, item.caption);
    const checked = item.research ?? (targets.length > 0 ? { findings: notChecked(targets), howToUse: null } : null);
    const found = checked && { ...checked, howToUse: checked.howToUse ?? howToUseGap(checked.findings) };
    await client.query(
      `UPDATE items SET status = 'ready', analysis = $2, research = $3, partial = $4, error_code = coalesce(error_code, $5), search_text = $6,
         updated_at = now() WHERE id = $1`,
      [itemId, JSON.stringify(analysis), found && JSON.stringify(found), item.partial || !item.analysis, item.analysis ? null : problem,
        searchText(analysis, item.caption, found)],
    );
  });
}

/** Gives the ending and the answer. The daily job calls it too, for a run that died and for an answer that got lost. */
export async function finish(itemId: string, attempt: number, problem: ErrorCode): Promise<void> {
  await settle(itemId, attempt, problem);
  await reply(itemId, attempt);
}

/**
 * Answers as soon as there is a reading or a failure. The key belongs to the round, which only he can start, so no
 * crash or restart makes him hear the same thing twice. The recipient is always the paired owner from our own table,
 * never anything from the reel.
 */
export async function reply(itemId: string, attempt: number): Promise<void> {
  const { rows } = await db().query<Ending & { round: number; owner: string }>(
    `SELECT round, status = 'failed' AS failed, coalesce(analysis->>'title', '') AS title, error_code AS why, owner.sender_id AS owner
     FROM items CROSS JOIN owner
     WHERE id = $1 AND attempt = $2 AND (status IN ('ready', 'failed') OR status = 'processing' AND analysis IS NOT NULL)`, [itemId, attempt]);
  if (rows[0]) await sendReply(`item:${itemId}:${rows[0].round}`, rows[0].owner, replyText(rows[0]));
}

/**
 * Not when there is something to answer with, once per round, and for all reels together at most once in ten minutes.
 * The number in the key is how many went out before: runs that ask at the same moment count the same, so only one of
 * them gets the key.
 */
export async function sayItIsSlow(itemId: string, attempt: number): Promise<void> {
  const { rows } = await db().query<{ before: number; owner: string }>(
    `WITH first AS (
       INSERT INTO replies (reply_key) SELECT 'slow:' || id || ':' || round FROM items
       WHERE id = $1 AND attempt = $2 AND status IN ('received', 'processing') AND analysis IS NULL
         AND NOT EXISTS (SELECT 1 FROM replies WHERE reply_key = 'item:' || items.id || ':' || round)
       ON CONFLICT DO NOTHING RETURNING 1
     ), sent AS (SELECT count(*)::int AS before, max(claimed_at) AS last FROM replies WHERE starts_with(reply_key, 'slow-notice:'))
     SELECT before, owner.sender_id AS owner FROM first, sent, owner WHERE last IS NULL OR last < now() - interval '10 minutes'`, [itemId, attempt]);
  if (rows[0]) await sendReply(`slow-notice:${rows[0].before}`, rows[0].owner, "Got it. Reading is slow right now, I'll message you as each reel is done.");
}

/** Always runs, also after an unsend. The path is worked out again because the row may be gone. */
export async function cleanUp(itemId: string, attempt: number): Promise<void> {
  const path = videoPath(itemId, attempt);
  await deleteVideo(path);
  await db().query("UPDATE items SET blob_path = NULL WHERE id = $1 AND blob_path = $2", [itemId, path]);
}
