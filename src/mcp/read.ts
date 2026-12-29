import pg from "pg";
import { db } from "../db.ts";

export type ReadResult<T> = { ok: true; value: T } | { ok: false; problem: string };

const ASLEEP = "The saved reels are waking up after a quiet spell. Make the same call again in a few seconds.";
const BROKEN = "The saved reels could not be read. Trying again may not help, so tell the user the bot needs fixing.";
const KEEP_TRYING_MS = 8_000;

// Everything is local to one transaction, because the hosted pooler gives each transaction a different session.
// Postgres itself refuses a write in here. The first reply also has a deadline: a connection can go silent while idle.
const BEGIN = { text: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", query_timeout: 1_500 };

async function readOnce<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  let healthy = false;
  // Without a listener, a connection that dies here would crash the process.
  const ignore = () => {};
  client.on("error", ignore);
  try {
    await client.query(BEGIN);
    await client.query("SET LOCAL statement_timeout = '8s'");
    const value = await work(client);
    await client.query("COMMIT");
    healthy = true;
    return value;
  } finally {
    client.removeListener("error", ignore);
    // Closing the connection also ends its transaction.
    client.release(!healthy);
  }
}

/** The database is unreachable, restarting, or out of connections, as opposed to our query being wrong. */
function isAsleep(error: unknown): boolean {
  if (error instanceof pg.DatabaseError) return /^(08|53|57P)/.test(error.code ?? "");
  return !(error instanceof TypeError || error instanceof RangeError);
}

/** Runs one read. Nothing is ever written, so trying again is safe. */
export async function read<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<ReadResult<T>> {
  const giveUpAt = Date.now() + KEEP_TRYING_MS;
  for (;;) {
    try {
      return { ok: true, value: await readOnce(work) };
    } catch (error) {
      // Only the code is logged. Postgres messages can quote saved text.
      console.error("mcp_read_failed", error instanceof pg.DatabaseError ? error.code : isAsleep(error) ? "unreachable" : "bug");
      if (!isAsleep(error)) return { ok: false, problem: BROKEN };
      if (Date.now() > giveUpAt) return { ok: false, problem: ASLEEP };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
