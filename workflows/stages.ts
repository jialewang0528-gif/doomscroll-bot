import * as z from "zod";
import { captionAsAnalysis, readCaption, readMedia } from "../src/analyze/gemini.ts";
import { replyTitle, storable } from "../src/analyze/text.ts";
import { db, inTransaction } from "../src/db.ts";
import { sendReply } from "../src/instagram/send.ts";
import { Failure } from "../src/media/failure.ts";
import { fetchMedia } from "../src/media/fetch.ts";
import { deleteVideo, loadVideo, saveVideo, videoPath } from "../src/media/store.ts";
import { findAll, howToUseGap, notChecked, targetsIn, writeHowToUse, type Finding } from "../src/research/research.ts";
import { Analysis, Research, type ErrorCode, type IncomingItem, type ItemStatus } from "../src/types.ts";
import { ERROR_CODES, FAILED, PARTIAL, type Why } from "./reasons.ts";
import type { Failed } from "./schedule.ts";

export type Outcome<T> = { result: T } | { failed: Failed };

/** `why` says what is missing. Not saved and no reason means this run no longer owns the item. */
export type Reading = { saved: boolean; why: Why | null };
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
 * leave one that nothing points to.
 *
 * A text to search is only there once an item had its ending. So a partial item with one was sent again, and is read
 * again. A reading without one belongs to a run that died, and is kept. If that run had already said "Saved", its claim
 * moves on to this attempt, in the same statement, so he is not told twice.
 */
async function begin(itemId: string, attempt: number): Promise<Work | null> {
  const sentAgain = "partial AND search_text <> ''";
  const { rows } = await db().query<Work>(
    `WITH mine AS (
       SELECT id, status, search_text = '' AND analysis IS NOT NULL AS restarted FROM items
       WHERE id = $1 AND attempt = $2 AND status IN ('received', 'processing') FOR UPDATE
     ), told AS (
       INSERT INTO replies (reply_key) SELECT 'item:' || id || ':' || $2 FROM mine
       WHERE status = 'received' AND restarted
         AND EXISTS (SELECT 1 FROM replies WHERE reply_key = 'item:' || id || ':' || $2 - 1)
         AND NOT EXISTS (SELECT 1 FROM replies WHERE reply_key = 'stuck:' || id || ':' || $2 - 1)
       ON CONFLICT DO NOTHING
     )
     UPDATE items SET status = 'processing', updated_at = now(), blob_path = $3, search_text = '',
       partial = partial AND NOT (${sentAgain}),
       analysis = CASE WHEN ${sentAgain} THEN NULL ELSE analysis END,
       research = CASE WHEN ${sentAgain} THEN NULL ELSE research END
     FROM mine WHERE items.id = mine.id RETURNING ${WORK}`,
    [itemId, attempt, videoPath(itemId, attempt)],
  );
  return rows[0] ?? null;
}

/** Loads the item if this run still owns it, and marks it as alive so the daily job does not call it stuck. */
async function loadMine(itemId: string, attempt: number): Promise<Work | null> {
  const { rows } = await db().query<Work>(`UPDATE items SET updated_at = now() WHERE ${MINE} RETURNING ${WORK}`, [itemId, attempt]);
  return rows[0] ?? null;
}

/** False if this run no longer owns the item, and then nothing was written. */
async function saveMine(itemId: string, attempt: number, column: "analysis" | "research", value: Analysis | Research, partial?: boolean): Promise<boolean> {
  const { rowCount } = await db().query(
    `UPDATE items SET ${column} = $3, partial = coalesce($4, partial), updated_at = now() WHERE ${MINE}`,
    [itemId, attempt, JSON.stringify(value), partial ?? null],
  );
  return rowCount === 1;
}

/** Google has been paid by now, so a database that is away counts as a paid try and not as an outage. */
async function savePaid(itemId: string, attempt: number, analysis: Analysis, partial: boolean): Promise<boolean> {
  return saveMine(itemId, attempt, "analysis", analysis, partial).catch(() => { throw new Failure("reading_not_saved", "again"); });
}

/** Reads the video while a copy is being saved. The copy is only for retries, because Meta's address stops working. */
export async function readVideo(itemId: string, attempt: number, firstTry: boolean): Promise<Reading> {
  const item = await begin(itemId, attempt);
  if (!item) return NOT_MINE;
  if (item.analysis) return COMPLETE;
  const onlyLink: Reading = { saved: false, why: item.kind === "link" ? "link" : "page" };
  if (!item.sourceUrl) return onlyLink;
  const path = videoPath(itemId, attempt);
  const copy = firstTry ? null : await loadVideo(path).catch(() => null);
  const media = copy ?? (await fetchMedia(item.sourceUrl));
  if (!media) return onlyLink;
  const saved = copy ? null : saveVideo(path, media).catch(() => console.warn("video_not_saved", { itemId }));
  try {
    const analysis = await readMedia(media, item.caption);
    // Instagram may pass on a post with several slides as a single image, and nothing in the message says so.
    const maybeMore = item.kind === "ig_post" && media.type.startsWith("image/");
    const mine = await savePaid(itemId, attempt, maybeMore ? withSlideNote(analysis) : analysis, maybeMore);
    return mine ? COMPLETE : NOT_MINE;
  } finally {
    await saved;
  }
}

const SLIDE_NOTE = " (Only one image of this post arrived. If it has more slides, they were not read.)";
function withSlideNote(analysis: Analysis): Analysis {
  return { ...analysis, summary: storable(analysis.summary, 2000 - SLIDE_NOTE.length) + SLIDE_NOTE };
}

/** Used when there is no video to read. Returns whether anything was saved. */
export async function readCaptionOnly(itemId: string, attempt: number): Promise<boolean> {
  const item = await loadMine(itemId, attempt);
  if (item?.analysis) return true;
  if (!item?.caption?.trim()) return false;
  return savePaid(itemId, attempt, await readCaption(item.caption), true);
}

/** Each finding is saved as soon as it is there, so neither a retry nor a killed process pays for it twice. */
export async function research(itemId: string, attempt: number): Promise<void> {
  const item = await loadMine(itemId, attempt);
  if (!item?.analysis) return;
  let saves: Promise<unknown> = Promise.resolve();
  const save = (findings: Finding[]) => {
    const now = { findings: [...findings], howToUse: null };
    saves = saves.then(() => saveMine(itemId, attempt, "research", now));
  };
  const { findings, failure } = await findAll(item.analysis, item.caption, { known: item.research?.findings ?? [], onFound: save });
  save(findings);
  await saves;
  if (failure) throw failure;
}

export async function explain(itemId: string, attempt: number): Promise<void> {
  const item = await loadMine(itemId, attempt);
  if (!item?.research || item.research.howToUse) return;
  const howToUse = await writeHowToUse(item.research.findings);
  if (howToUse) await saveMine(itemId, attempt, "research", { ...item.research, howToUse });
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
      `UPDATE items SET status = 'ready', error_code = NULL, analysis = $2, research = $3, partial = $4, search_text = $5, updated_at = now() WHERE id = $1`,
      [itemId, JSON.stringify(analysis), found && JSON.stringify(found), item.partial || !item.analysis, searchText(analysis, item.caption, found)],
    );
  });
}

type Ending = { failed: boolean; partial: boolean; oneImage: boolean; title: string };
export function replyText({ failed, partial, oneImage, title }: Ending, why: Why | null): string {
  if (failed) return FAILED[why ?? "internal"];
  if (oneImage) return `Saved one image: ${replyTitle(title)}\nIf the post has more slides, send me screenshots of them.`;
  if (partial) return `Saved, but only from its caption: ${replyTitle(title)}\n${PARTIAL[why ?? "internal"]}`;
  return `Saved: ${replyTitle(title)}`;
}

/** Gives the ending and the answer. The daily job calls it too, for a run that died, and knows only the stored code. */
export async function finish(itemId: string, attempt: number, why: Why | ErrorCode | null): Promise<void> {
  const known = why && why in FAILED ? (why as Why) : "internal";
  await settle(itemId, attempt, ERROR_CODES[known]);
  await reply(itemId, attempt, known);
}

/**
 * Answers as soon as there is a reading or a failure, once per attempt. The recipient is always the paired owner from
 * our own table, never anything from the reel.
 */
export async function reply(itemId: string, attempt: number, why: Why | null): Promise<void> {
  const { rows } = await db().query<Ending & { owner: string }>(
    `SELECT status = 'failed' AS failed, partial, coalesce(analysis->>'title', '') AS title, owner.sender_id AS owner,
       coalesce(right(analysis->>'summary', length($3)) = $3, false) AS "oneImage"
     FROM items CROSS JOIN owner
     WHERE id = $1 AND attempt = $2 AND (status IN ('ready', 'failed') OR status = 'processing' AND analysis IS NOT NULL)`, [itemId, attempt, SLIDE_NOTE]);
  if (rows[0]) await sendReply(`item:${itemId}:${attempt}`, rows[0].owner, replyText(rows[0], why));
}

/** Not when there is something to answer with, and not again while he is still waiting for the answer to the last one. */
export async function sayItIsSlow(itemId: string, attempt: number): Promise<void> {
  const claimed = (kind: string) => `EXISTS (SELECT 1 FROM replies WHERE reply_key = '${kind}:' || items.id || ':' || try)`;
  const { rows } = await db().query<{ owner: string }>(
    `SELECT owner.sender_id AS owner FROM items CROSS JOIN owner
     WHERE id = $1 AND attempt = $2 AND status IN ('received', 'processing') AND analysis IS NULL
       AND NOT EXISTS (SELECT 1 FROM generate_series(1, attempt) AS try WHERE ${claimed("slow")} AND NOT ${claimed("item")})`, [itemId, attempt]);
  if (rows[0]) await sendReply(`slow:${itemId}:${attempt}`, rows[0].owner, "Got it. Reading is slow right now, I'll message you when it's done.");
}

/** Always runs, also after an unsend. The path is worked out again because the row may be gone. */
export async function cleanUp(itemId: string, attempt: number): Promise<void> {
  const path = videoPath(itemId, attempt);
  await deleteVideo(path);
  await db().query("UPDATE items SET blob_path = NULL WHERE id = $1 AND blob_path = $2", [itemId, path]);
}
