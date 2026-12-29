import { list } from "@vercel/blob";
import { db, inTransaction } from "../db.ts";
import { admitRun } from "./cap.ts";
import { within } from "./deadline.ts";
import { ownerId, type Reply, type Run, type StartRun } from "./receive.ts";

const MAX_ATTEMPTS = 3;
const VIDEO_GRACE_MS = 60 * 60 * 1000;

/**
 * A run that has not touched its item for six hours is dead. Its run already exists, so starting the same attempt
 * would do nothing: the item goes back to `received` under a new attempt number, and `startWaiting` picks it up.
 * An item that died on its third attempt is failed instead, so it does not cost money every day forever.
 */
export async function restartStuck(): Promise<Reply[]> {
  const stuck = "status = 'processing' AND updated_at < now() - interval '6 hours'";
  const failed = await db().query<{ id: string; attempt: number }>(
    `UPDATE items SET status = 'failed', error_code = 'internal', updated_at = now()
     WHERE ${stuck} AND attempt >= $1 RETURNING id, attempt`, [MAX_ATTEMPTS]);
  await db().query(
    `UPDATE items SET status = 'received', attempt = attempt + 1, updated_at = now() WHERE ${stuck} AND attempt < $1`, [MAX_ATTEMPTS]);
  const to = await ownerId();
  if (!to) return [];
  return failed.rows.map(({ id, attempt }) => (
    { key: `stuck:${id}:${attempt}`, to, text: "I couldn't finish one of your reels. Send it again to retry." }));
}

/**
 * Starts everything still `received`, oldest first: items held by the cap, items just put back, and items whose start
 * was never confirmed. That is safe for any of them, because starting an attempt that already exists does nothing.
 */
export async function startWaiting(start: StartRun): Promise<void> {
  await db().query("DELETE FROM settings WHERE starts_with(key, 'run:') AND expires_at < now()");
  const { rows } = await db().query<Run>(
    `SELECT id AS "itemId", attempt FROM items WHERE status = 'received' ORDER BY created_at, id`);
  let failures = 0;
  for (const { itemId, attempt } of rows) {
    try {
      if (await inTransaction((client) => admitRun(client, itemId, attempt))) await within(10_000, start(itemId, attempt));
    } catch {
      failures++;
      console.error("start_failed", itemId);
    }
  }
  if (failures > 0) throw new Error("start_waiting_incomplete");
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
