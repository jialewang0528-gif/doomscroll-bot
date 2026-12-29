import pg from "pg";
import { config } from "./config.ts";

let pool: pg.Pool | undefined;

export function db(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config().DATABASE_URL, max: 5, connectionTimeoutMillis: 3000,
      // Without this, connections that go silent are never given back, and the server answers nothing until it is replaced.
      query_timeout: 10_000,
    });
    pool.on("error", () => console.error("db_idle_connection_error"));
  }
  return pool;
}

export async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db().connect();
  // Without a listener, a connection that dies mid-transaction crashes the whole process.
  let broken = false;
  const onError = () => { broken = true; };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(onError);
    throw error;
  } finally {
    client.removeListener("error", onError);
    client.release(broken);
  }
}
