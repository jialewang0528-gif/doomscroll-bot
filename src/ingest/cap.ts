import type pg from "pg";
import { config } from "../config.ts";

export type Run = { itemId: string; attempt: number };

/**
 * Returns the runs that may start: those already let in, then as many others as today still has room for (UTC day),
 * in the order given. Every admission is remembered, so a redelivery after a crash is never charged twice, and an
 * unsend never gives room back. The caller must hold the inbox lock.
 */
export async function admitRuns(client: pg.PoolClient, runs: Run[]): Promise<Run[]> {
  const keyOf = ({ itemId, attempt }: Run) => `run:${itemId}:${attempt}`;
  const keys = runs.map(keyOf);
  await client.query(
    `INSERT INTO settings (key, value, expires_at)
     SELECT asked.key, '', now() + interval '2 days' FROM unnest($1::text[]) WITH ORDINALITY AS asked (key, place)
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE settings.key = asked.key)
     ORDER BY place
     LIMIT greatest(0, $2 - (SELECT count(*) FROM settings
       WHERE starts_with(key, 'run:') AND updated_at >= date_trunc('day', now(), 'UTC')))`,
    [keys, config().DAILY_ITEM_CAP],
  );
  const { rows } = await client.query<{ key: string }>("SELECT key FROM settings WHERE key = ANY($1)", [keys]);
  const admitted = new Set(rows.map((row) => row.key));
  return runs.filter((run) => admitted.has(keyOf(run)));
}
