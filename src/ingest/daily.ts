import { list } from "@vercel/blob";
import { replyTitle } from "../analyze/text.ts";
import { db } from "../db.ts";
import { admitRuns, type Run } from "./cap.ts";
import { changeInbox } from "./inbox.ts";
import { ownerId, startAll, type Reply, type StartRun } from "./receive.ts";

const MAX_ATTEMPTS = 3;
const VIDEO_GRACE_MS = 60 * 60 * 1000;

/**
 * A run is dead when it has not touched its item for six hours, or was let in six hours ago and never began. Asking for
 * the same attempt again would do nothing, because it already exists, so the item goes back to `received` under a new
 * attempt number and `startWaiting` picks it up. An item held by the cap was never let in, so it keeps its number.
 * An item whose third attempt died is failed instead, so it does not cost money every day forever.
 */
export async function restartStuck(): Promise<Reply[]> {
  const stuck = `(status = 'processing' AND updated_at < now() - interval '6 hours' OR status = 'received' AND EXISTS (
    SELECT 1 FROM settings WHERE key = 'run:' || items.id || ':' || attempt AND settings.updated_at < now() - interval '6 hours'))`;
  const failed = await db().query<{ id: string; attempt: number; caption: string | null }>(
    `UPDATE items SET status = 'failed', error_code = 'internal', updated_at = now()
     WHERE ${stuck} AND attempt >= $1 RETURNING id, attempt, caption`, [MAX_ATTEMPTS]);
  await db().query(
    `UPDATE items SET status = 'received', attempt = attempt + 1, updated_at = now() WHERE ${stuck} AND attempt < $1`, [MAX_ATTEMPTS]);
  // Only now, because the check above needs the records of runs that never began.
  await db().query("DELETE FROM settings WHERE starts_with(key, 'run:') AND expires_at < now()");
  const to = await ownerId();
  if (!to) return [];
  return failed.rows.map(({ id, attempt, caption }) => (
    { key: `stuck:${id}:${attempt}`, to, text: `I couldn't finish reading ${replyTitle(caption ?? "")}. Send it again to retry.` }));
}

/**
 * Starts everything still `received`, oldest first: items held by the cap, items just put back, and items whose start
 * was never confirmed. That is safe for any of them, because starting an attempt that already exists does nothing.
 */
export async function startWaiting(start: StartRun): Promise<void> {
  const runs = await changeInbox(async (client) => {
    const { rows } = await client.query<Run>(
      `SELECT id AS "itemId", attempt FROM items WHERE status = 'received' ORDER BY created_at, id`);
    return admitRuns(client, rows);
  });
  if (!(await startAll(runs, start))) throw new Error("start_waiting_incomplete");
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
    } catch {
      failures++;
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
