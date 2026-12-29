import { setTimeout as pause } from "node:timers/promises";
import { list } from "@vercel/blob";
import { db } from "../db.ts";
import type { ErrorCode } from "../types.ts";
import { admitRuns, type Run } from "./cap.ts";
import { changeInbox } from "./inbox.ts";
import { ownerId, startAll, type StartRun } from "./receive.ts";
import { safeCode } from "./safe-code.ts";

type SendReply = (replyKey: string, recipientId: string, text: string) => Promise<void>;
/** The workflow's own ending: ready with whatever was read, failed only with nothing, and one reply either way. */
type Finish = (itemId: string, attempt: number, problem: ErrorCode) => Promise<unknown>;

const MAX_ATTEMPTS = 3;
const VIDEO_GRACE_MS = 60 * 60 * 1000;
/** A long video needs about half of the server's memory, so held reels are not all read at the same moment. */
const START_GAP_MS = 3000;

/**
 * A run is dead when it has not touched its item for six hours, or was let in six hours ago and never began. Asking for
 * the same attempt again would do nothing, because it already exists. An item held by the cap was never let in.
 */
const DEAD_RUN = `(status = 'processing' AND updated_at < now() - interval '6 hours' OR status = 'received' AND EXISTS (
  SELECT 1 FROM settings WHERE key = 'run:' || items.id || ':' || attempt AND settings.updated_at < now() - interval '6 hours'))`;

/** Tells the owner when replies are about to stop, at most once a week, because nobody reads the log. */
export async function checkAccess(check: () => Promise<void>, send: SendReply): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (safeCode(error).startsWith("instagram_token_")) await warnOwner(safeCode(error), send);
    throw error;
  }
}

async function warnOwner(code: string, send: SendReply): Promise<void> {
  const recent = await db().query("SELECT 1 FROM replies WHERE starts_with(reply_key, 'alert:') AND claimed_at > now() - interval '7 days'");
  const to = await ownerId();
  if (!to || recent.rowCount) return;
  await send(`alert:${new Date().toISOString().slice(0, 10)}`, to, code === "instagram_token_expires_soon"
    ? "My Instagram access ends within two weeks. Make a new token in the Meta App Dashboard, or I'll stop replying."
    : "My daily Instagram check failed. If I stop replying, make a new token in the Meta App Dashboard.");
}

/** Puts items whose run died back to `received` under a new attempt number, and `startWaiting` picks them up. */
export async function restartStuck(): Promise<void> {
  await db().query(`UPDATE items SET status = 'received', attempt = attempt + 1 WHERE ${DEAD_RUN} AND attempt < $1`, [MAX_ATTEMPTS]);
}

/**
 * Ends items whose third attempt died, so they do not cost money every day forever, and sends every reply that a crash
 * swallowed. Only endings since the last daily job count, so a new version never brings up old reels.
 */
export async function finishEndings(finish: Finish): Promise<void> {
  const { rows } = await db().query<Run & { error: ErrorCode }>(
    `SELECT id AS "itemId", attempt, coalesce(error_code, 'internal') AS error FROM items WHERE ${DEAD_RUN} AND attempt >= $1
       OR status IN ('ready', 'failed') AND updated_at > now() - interval '26 hours'
         AND NOT EXISTS (SELECT 1 FROM replies WHERE reply_key = 'item:' || items.id || ':' || attempt)`, [MAX_ATTEMPTS]);
  let failures = 0;
  for (const { itemId, attempt, error } of rows) {
    await finish(itemId, attempt, error).catch((problem: unknown) => {
      failures++;
      console.error("finish_failed", itemId, safeCode(problem));
    });
  }
  if (failures > 0) throw new Error("finish_endings_incomplete");
}

/**
 * Starts everything still `received`: first what was already let in but never confirmed, then what the cap held, oldest
 * first. Starting an attempt that already exists does nothing. Each is let in only when its turn comes, so a job that
 * is cut off leaves the rest exactly as they were.
 */
export async function startWaiting(start: StartRun, gapMs = START_GAP_MS): Promise<void> {
  await db().query(`DELETE FROM settings WHERE starts_with(key, 'run:') AND expires_at < now()
    AND NOT EXISTS (SELECT 1 FROM items WHERE status = 'received' AND key = 'run:' || id || ':' || attempt)`);
  const { rows } = await db().query<Run>(
    `SELECT id AS "itemId", attempt FROM items WHERE status = 'received'
     ORDER BY EXISTS (SELECT 1 FROM settings WHERE key = 'run:' || id || ':' || attempt) DESC, created_at, id`);
  let complete = true;
  for (const [index, run] of rows.entries()) {
    if (index > 0) await pause(gapMs);
    const admitted = await changeInbox((client) => admitRuns(client, [run]));
    if (admitted.length === 0) break;
    if (!(await startAll(admitted, start))) complete = false;
  }
  if (!complete) throw new Error("start_waiting_incomplete");
}

/**
 * Deletes every stored video that no unfinished item needs. Working from storage rather than from the database also
 * finds videos whose item was unsent, and those left by a crash before their path was saved.
 */
export async function deleteOrphanVideos(remove: (path: string) => Promise<void>): Promise<void> {
  let failures = 0;
  for (const path of await oldVideos()) {
    try {
      if (await isNeeded(path)) continue;
      await remove(path);
      await db().query("UPDATE items SET blob_path = NULL WHERE blob_path = $1", [path]);
    } catch (error) {
      failures++;
      console.error("delete_video_failed", safeCode(error));
    }
  }
  if (failures > 0) throw new Error("delete_videos_incomplete");
}

/** Paths are `reels/<item id>/<attempt>`. A new one gets an hour for its run to record it. */
async function oldVideos(): Promise<string[]> {
  const paths: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix: "reels/", ...(cursor ? { cursor } : {}), abortSignal: AbortSignal.timeout(20_000) });
    const old = page.blobs.filter((blob) => Date.now() - blob.uploadedAt.getTime() > VIDEO_GRACE_MS);
    paths.push(...old.map((blob) => blob.pathname));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return paths;
}

async function isNeeded(path: string): Promise<boolean> {
  const { rowCount } = await db().query(
    "SELECT 1 FROM items WHERE status IN ('received', 'processing') AND (blob_path = $1 OR id::text = $2)", [path, path.split("/")[1]]);
  return rowCount !== 0;
}
