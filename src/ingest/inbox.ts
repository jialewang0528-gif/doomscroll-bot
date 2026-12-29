import type pg from "pg";
import { inTransaction } from "../db.ts";

/**
 * One change to the inbox at a time. It has one owner, so waiting costs nothing, and no two deliveries can miss each
 * other's unsend, overfill the day, or deadlock. A lock, because a check alone misses what is not committed yet.
 * The time limits matter when a server is frozen while holding it: Postgres then lets go by itself.
 */
export function changeInbox<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return inTransaction(async (client) => {
    await client.query(`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '3s', true),
      set_config('idle_in_transaction_session_timeout', '5s', true)`);
    // A statement of its own, so everything after it sees what the last holder committed.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('inbox', 0))");
    return work(client);
  });
}
