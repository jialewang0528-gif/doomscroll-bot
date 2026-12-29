import { RetryableError, getStepMetadata } from "workflow";
import * as z from "zod";
import { captionAsAnalysis, readCaption, readMedia } from "../src/analyze/gemini.ts";
import { replyTitle, storable } from "../src/analyze/text.ts";
import { db, inTransaction } from "../src/db.ts";
import { sendReply } from "../src/instagram/send.ts";
import { Failure } from "../src/media/failure.ts";
import { fetchMedia } from "../src/media/fetch.ts";
import { deleteVideo, loadVideo, saveVideo, videoPath } from "../src/media/store.ts";
import { findAll, howToUseGap, notChecked, targetsIn, writeHowToUse } from "../src/research/research.ts";
import { Analysis, Research, type ErrorCode, type ItemStatus } from "../src/types.ts";

/** "stop" means this run no longer owns the item: it was unsent, finished, or a newer attempt took over. */
export type StageResult = "ok" | "stop" | ErrorCode;

type Tries = { first: boolean; last: boolean };
type Stage<T> = {
  name: string;
  itemId: string;
  /** Seconds to wait before each retry. */
  delays: readonly number[];
  work: (tries: Tries) => Promise<T>;
  giveUp: (failure: Failure) => T;
};

const TRIES_AGAIN = 2;

/** Errors from Postgres and from our own bugs carry details, so only a code leaves this file. */
export function asFailure(error: unknown): Failure {
  if (error instanceof Failure) return error;
  const badData = error instanceof Error && "code" in error && /^(22|23|42)/.test(String(error.code));
  const ourBug = error instanceof TypeError || error instanceof z.ZodError;
  return badData || ourBug ? new Failure("internal_error", "again") : new Failure("database_unreachable", "wait");
}

/** Tests set STAGE_RETRY_DELAY_MS so they do not wait for hours. */
export function retryAfterMs(seconds: number): number {
  return Number(process.env.STAGE_RETRY_DELAY_MS ?? seconds * 1000);
}

/** Runs one step's work. Temporary failures are retried on the schedule, then turned into a normal result. */
export async function runStage<T>({ name, itemId, delays, work, giveUp }: Stage<T>): Promise<T> {
  const { attempt } = getStepMetadata();
  try {
    return await work({ first: attempt === 1, last: attempt > delays.length });
  } catch (error) {
    const failure = asFailure(error);
    console.warn("stage_failed", { stage: name, itemId, attempt, code: failure.message });
    const retries = { wait: delays.length, again: Math.min(TRIES_AGAIN, delays.length), never: 0 }[failure.retry];
    const delay = delays[attempt - 1];
    if (attempt > retries || delay === undefined) return giveUp(failure);
    throw new RetryableError(failure.message, { retryAfter: retryAfterMs(delay) });
  }
}

const MINE = "id = $1 AND attempt = $2 AND status = 'processing'";

type Work = { sourceUrl: string | null; caption: string | null; analysis: Analysis | null; research: Research | null };
const WORK = `source_url AS "sourceUrl", caption, analysis, research`;

/**
 * Takes the item for this attempt. The video's path is recorded before the video exists, so a crash can never
 * leave one that nothing points to. A new attempt reads the video again if the last one only got the caption.
 */
async function begin(itemId: string, attempt: number): Promise<Work | null> {
  const { rows } = await db().query<Work>(
    `UPDATE items SET status = 'processing', updated_at = now(), blob_path = $3, partial = false,
       analysis = CASE WHEN partial THEN NULL ELSE analysis END,
       research = CASE WHEN partial THEN NULL ELSE research END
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

async function saveMine(itemId: string, attempt: number, column: "analysis" | "research", value: Analysis | Research, partial?: boolean): Promise<StageResult> {
  const { rowCount } = await db().query(
    `UPDATE items SET ${column} = $3, partial = coalesce($4, partial), updated_at = now() WHERE ${MINE}`,
    [itemId, attempt, JSON.stringify(value), partial ?? null],
  );
  return rowCount === 1 ? "ok" : "stop";
}

/** Reads the video while a copy is being saved. The copy is only for retries, because Meta's address stops working. */
export async function readVideo(itemId: string, attempt: number, { first }: Tries): Promise<StageResult> {
  const item = await begin(itemId, attempt);
  if (!item) return "stop";
  if (item.analysis) return "ok";
  if (!item.sourceUrl) return "video_unavailable";
  const path = videoPath(itemId, attempt);
  const copy = first ? null : await loadVideo(path).catch(() => null);
  const media = copy ?? (await fetchMedia(item.sourceUrl));
  if (!media) return "video_unavailable";
  const saved = copy ? null : saveVideo(path, media).catch(() => console.warn("video_not_saved", { itemId }));
  try {
    return await saveMine(itemId, attempt, "analysis", await readMedia(media, item.caption));
  } finally {
    await saved;
  }
}

export function readProblem(failure: Failure): ErrorCode {
  if (failure.message === "video_too_large") return "video_too_large";
  if (failure.message.startsWith("media_")) return "video_unavailable";
  return failure.message.startsWith("gemini_") ? "reader_failed" : "internal";
}

/** Used when there is no video to read. `problem` is why, and stays the answer if there is no caption either. */
export async function readCaptionOnly(itemId: string, attempt: number, problem: ErrorCode): Promise<StageResult> {
  const item = await loadMine(itemId, attempt);
  if (!item) return "stop";
  if (item.analysis) return "ok";
  if (!item.caption?.trim()) return problem;
  return saveMine(itemId, attempt, "analysis", await readCaption(item.caption), true);
}

/** The findings are saved before the explanation is written, so a crash in between does not pay for them twice. */
export async function research(itemId: string, attempt: number, { last }: Tries): Promise<StageResult> {
  const item = await loadMine(itemId, attempt);
  if (!item?.analysis) return "stop";
  let found = item.research;
  if (!found) {
    found = { findings: await findAll(item.analysis, item.caption, last), howToUse: null };
    if ((await saveMine(itemId, attempt, "research", found)) === "stop") return "stop";
  }
  const howToUse = await writeHowToUse(found.findings);
  return howToUse ? saveMine(itemId, attempt, "research", { ...found, howToUse }) : "ok";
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
async function settle(itemId: string, attempt: number, problem: ErrorCode): Promise<StageResult> {
  return inTransaction(async (client) => {
    const { rows } = await client.query<Work & { status: ItemStatus; partial: boolean }>(
      `SELECT status, partial, caption, analysis, research FROM items WHERE id = $1 AND attempt = $2 FOR UPDATE`, [itemId, attempt]);
    const item = rows[0];
    if (!item) return "stop";
    if (item.status === "ready" || item.status === "failed") return "ok";
    const analysis = item.analysis ?? (item.caption?.trim() ? captionAsAnalysis(item.caption) : null);
    if (!analysis) {
      await client.query("UPDATE items SET status = 'failed', error_code = $2, updated_at = now() WHERE id = $1", [itemId, problem]);
      return "ok";
    }
    const targets = targetsIn(analysis, item.caption);
    const checked = item.research ?? (targets.length > 0 ? { findings: notChecked(targets), howToUse: null } : null);
    const found = checked && { ...checked, howToUse: checked.howToUse ?? howToUseGap(checked.findings) };
    await client.query(
      `UPDATE items SET status = 'ready', error_code = NULL, analysis = $2, research = $3, partial = $4, search_text = $5, updated_at = now() WHERE id = $1`,
      [itemId, JSON.stringify(analysis), found && JSON.stringify(found), item.partial || !item.analysis, searchText(analysis, item.caption, found)],
    );
    return "ok";
  });
}

const FAILURE_REPLIES: Record<ErrorCode, string> = {
  video_unavailable: "I couldn't open that one, and it had no caption to save. Send me a screen recording of it instead.",
  video_too_large: "That video is too big for me (over 100 MB). Send me a screen recording of the part you want.",
  reader_failed: "I couldn't read that one. Send it again to retry, or send a screen recording.",
  storage_failed: "I couldn't store that one. Send it again to retry.",
  internal: "Something broke on my side. Send it again to retry.",
};

export function replyText(status: ItemStatus, partial: boolean, title: string, error: ErrorCode | null): string {
  if (status === "failed") return FAILURE_REPLIES[error ?? "internal"];
  return `${partial ? "Saved, but I could only read the caption" : "Saved"}: ${replyTitle(title)}`;
}

/** Both parts are safe to repeat: an ending is never changed, and a reply is claimed before it is sent. */
export async function finish(itemId: string, attempt: number, problem: ErrorCode): Promise<StageResult> {
  await settle(itemId, attempt, problem);
  return reply(itemId, attempt);
}

/** The recipient is always the paired owner from our own table, never anything from the reel. */
async function reply(itemId: string, attempt: number): Promise<StageResult> {
  const { rows } = await db().query<{ status: ItemStatus; partial: boolean; title: string | null; error: ErrorCode | null; owner: string }>(
    `SELECT status, partial, analysis->>'title' AS title, error_code AS error, owner.sender_id AS owner
     FROM items CROSS JOIN owner WHERE id = $1 AND attempt = $2 AND status IN ('ready', 'failed')`, [itemId, attempt]);
  const item = rows[0];
  if (!item) return "stop";
  await sendReply(`item:${itemId}:${attempt}`, item.owner, replyText(item.status, item.partial, item.title ?? "", item.error));
  return "ok";
}

/** Always runs, also after an unsend. The path is worked out again because the row may be gone. */
export async function cleanUp(itemId: string, attempt: number): Promise<StageResult> {
  const path = videoPath(itemId, attempt);
  await deleteVideo(path);
  await db().query("UPDATE items SET blob_path = NULL WHERE id = $1 AND blob_path = $2", [itemId, path]);
  return "ok";
}

