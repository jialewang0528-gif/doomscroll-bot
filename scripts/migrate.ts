import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

const LOCK = 7_301_946_250;
type Migration = { name: string; sql: string; checksum: string };

async function readMigrations(folder: URL): Promise<Migration[]> {
  const names = (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => {
    const sql = await readFile(new URL(name, folder), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  }));
}

/** What has run must be exactly the start of the list: nothing edited, removed, or slipped in between. */
function pending(all: Migration[], applied: { name: string; checksum: string }[]): Migration[] {
  applied.forEach((done, i) => {
    const file = all[i];
    if (file?.name !== done.name) throw new Error(`Migration ${done.name} already ran, but the files no longer match that order. Add new files at the end.`);
    if (file.checksum !== done.checksum) throw new Error(`Migration ${done.name} was edited after it ran. Restore it and add a new file instead.`);
  });
  return all.slice(applied.length);
}

/** Everything pending runs in one transaction, so a failure leaves the database as it was. */
export async function migrate(connectionString: string, folder: URL): Promise<string[]> {
  const all = await readMigrations(folder);
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query("BEGIN");
    // A transaction lock, not a session one, because it also works through a pooled connection.
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations ORDER BY name COLLATE \"C\"");
    const todo = pending(all, applied.rows);
    for (const { name, sql, checksum } of todo) {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
    }
    await client.query("COMMIT");
    return todo.map(({ name }) => name);
  } finally {
    // Closing without a COMMIT rolls everything back.
    await client.end();
  }
}

if (import.meta.main) {
  try {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    const ran = await migrate(url, new URL("../migrations/", import.meta.url));
    console.log(ran.length > 0 ? `Applied: ${ran.join(", ")}` : "Nothing to apply");
  } catch (error) {
    // The message only: the full object can hold the connection string.
    console.error(`Migration failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
}
