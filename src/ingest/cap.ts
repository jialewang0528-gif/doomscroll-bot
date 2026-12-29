import type pg from "pg";
import { config } from "../config.ts";

/**
 * Lets a run start if today still has room (UTC day), and remembers that it did. Asking again for the same
 * run is free, so a redelivery after a crash is never charged twice, and an unsend never gives room back.
 * Call it last in a transaction: the lock is shared by everyone and held until commit.
 */
export async function admitRun(client: pg.PoolClient, itemId: string, attempt: number): Promise<boolean> {
  // A statement of its own, so the count below sees everything committed before the lock was ours.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('daily_cap', 0))");
  const key = `run:${itemId}:${attempt}`;
  await client.query(
    `INSERT INTO settings (key, value, expires_at)
     SELECT $1, '', now() + interval '2 days'
     WHERE (SELECT count(*) FROM settings WHERE starts_with(key, 'run:')
            AND updated_at >= date_trunc('day', now(), 'UTC')) < $2
     ON CONFLICT DO NOTHING`,
    [key, config().DAILY_ITEM_CAP],
  );
  return (await client.query("SELECT 1 FROM settings WHERE key = $1", [key])).rowCount === 1;
}
