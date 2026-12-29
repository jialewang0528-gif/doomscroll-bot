import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { Stop } from "./common.ts";

const LOCK = 7_301_946_250;
const APPLIED = 'SELECT name, checksum FROM schema_migrations ORDER BY name COLLATE "C"';
type Migration = { name: string; sql: string; checksum: string };

export async function readMigrations(folder: URL): Promise<Migration[]> {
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
    if (file?.name !== done.name) throw new Stop(`Migration ${done.name} already ran, but the files no longer match that order. Add new files at the end.`);
    if (file.checksum !== done.checksum) throw new Stop(`Migration ${done.name} was edited after it ran. Restore it and add a new file instead.`);
  });
  return all.slice(applied.length);
}

/** The direct address when there is one. A pooler can hand each statement to a different session. */
export function migrationUrl(env: Record<string, string | undefined>): string {
  const url = env.DATABASE_URL_UNPOOLED || env.DATABASE_URL;
  if (!url) throw new Error("no database address. Put DATABASE_URL_UNPOOLED in .env.local, then run: node --env-file=.env.local scripts/migrate.ts");
  return url;
}

/** Any other encoding counts bytes instead of characters, which breaks search and can cut a letter in half. */
async function requireUtf8(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ server_encoding: string }>("SHOW server_encoding");
  const encoding = rows[0]?.server_encoding;
  if (encoding !== "UTF8") throw new Error(`This database uses ${encoding}, not UTF8. Create one with ENCODING 'UTF8' and use its address instead.`);
}

/** The files that still have to run. Changes nothing. */
export async function notYetApplied(database: Pick<pg.Pool, "query">, folder: URL): Promise<string[]> {
  const all = await readMigrations(folder);
  const { rows } = await database.query<{ there: boolean }>("SELECT to_regclass('schema_migrations') IS NOT NULL AS there");
  if (!rows[0]?.there) return all.map(({ name }) => name);
  const applied = await database.query<{ name: string; checksum: string }>(APPLIED);
  return pending(all, applied.rows).map(({ name }) => name);
}

/** Everything pending runs in one transaction, so a failure leaves the database as it was. */
export async function migrate(connectionString: string, folder: URL): Promise<string[]> {
  const all = await readMigrations(folder);
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await requireUtf8(client);
    await client.query("BEGIN");
    // A transaction lock, so it is safe even if only the pooled address is set.
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = await client.query<{ name: string; checksum: string }>(APPLIED);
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
    const url = migrationUrl(process.env);
    const ran = await migrate(url, new URL("../migrations/", import.meta.url));
    console.log(ran.length > 0 ? `Applied: ${ran.join(", ")}` : "Nothing to apply");
  } catch (error) {
    // The message only: the full object can hold the connection string.
    console.error(`Migration failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
}
