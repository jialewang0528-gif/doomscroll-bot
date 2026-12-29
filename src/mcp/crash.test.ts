import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";
import pg from "pg";
import { expect, inject, test } from "vitest";
import { parseConfig } from "../config.ts";

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "../..");
const CRASH = join(import.meta.dirname, "crash.fixture.mjs");
type Outcome = { killed: boolean; output: string };

const start = (script: string, cwd: string, env: Record<string, string>): Promise<Outcome> =>
  run(process.execPath, ["--import", CRASH, join(ROOT, "scripts", script)], { cwd, env: { ...process.env, DATABASE_URL_UNPOOLED: "", ...env } }).then(
    ({ stdout, stderr }) => ({ killed: false, output: stdout + stderr }),
    (error: { signal: string | null; stdout: string; stderr: string }) => {
      if (error.signal !== "SIGKILL") throw new Error(error.stderr);
      return { killed: true, output: error.stdout + error.stderr };
    });

/** Tries every write in turn, until the script gets to the end without reaching the chosen one. */
async function atEveryWrite(attempt: (crashAt: string) => Promise<boolean>): Promise<number> {
  for (let write = 1; write < 50; write++) {
    const killed = await Promise.all(["before", "half", "after"].map((when) => attempt(`${write}:${when}`)));
    if (!killed.includes(true)) return write - 1;
  }
  throw new Error("The script never finished");
}

const readEnv = async (dir: string) => parseEnv(await readFile(join(dir, ".env.local"), "utf8").catch(() => ""));

test.each<[string, string]>([
  ["nothing there yet", ""],
  ["some settings already there", "# mine\nCRON_SECRET=keep-this-one-please\nGEMINI_API_KEY='my own key, 123456'\nPAIRING_CODE=\nLAST=no newline"],
])("new-secrets killed at any write, %s: a rerun finishes and changes no secret", async (_name, text) => {
  const writes = await atEveryWrite(async (crashAt) => {
    const dir = await mkdtemp(join(tmpdir(), "doomscroll-crash-"));
    try {
      if (text) await writeFile(join(dir, ".env.local"), text);
      const { killed } = await start("new-secrets.ts", dir, { CRASH_AT: crashAt });
      const between = await readEnv(dir);
      const keyBetween = await readFile(join(dir, ".env.mcp-key.local"), "utf8").catch(() => null);
      await start("new-secrets.ts", dir, {});

      const after = await readEnv(dir);
      const key = await readFile(join(dir, ".env.mcp-key.local"), "utf8");
      parseConfig({ GEMINI_API_KEY: "x".repeat(16), ...after, DATABASE_URL: "postgres://x", META_APP_SECRET: "x".repeat(16), IG_ACCOUNT_ID: "1" });
      expect([crashAt, after.TOKEN_ENCRYPTION_KEY?.length, after.PAIRING_CODE?.length, after.META_VERIFY_TOKEN?.length]).toEqual([crashAt, 64, 24, 43]);
      if (!text) expect(after.CRON_SECRET).toHaveLength(43);
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}\n$/);
      expect(after.MCP_KEY_SHA256).toBe(createHash("sha256").update(key.trim()).digest("hex"));
      // Whatever could already have been used stays as it was.
      expect(after).toMatchObject(Object.fromEntries(Object.entries({ ...parseEnv(text), ...between }).filter(([, value]) => value !== "")));
      if (keyBetween !== null) expect(key).toBe(keyBetween);
      if (text) expect((await readFile(join(dir, ".env.local"), "utf8")).startsWith(text)).toBe(true);
      expect((await readdir(dir)).sort()).toEqual([".env.local", ".env.mcp-key.local"]);
      for (const file of await readdir(dir)) expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
      return killed;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  expect(writes).toBeGreaterThan(1);
}, 60_000);

test("migrate killed at any query: a rerun finishes, once, and keeps the rows", async () => {
  const adminUrl = inject("adminUrl");
  const query = async (url: string, sql: string) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    return client.query(sql).finally(() => client.end());
  };
  const writes = await atEveryWrite(async (crashAt) => {
    const name = `c_${randomBytes(6).toString("hex")}`;
    await query(adminUrl, `CREATE DATABASE ${name}`);
    const url = adminUrl.replace(/\/postgres$/, `/${name}`);
    try {
      const { killed } = await start("migrate.ts", ROOT, { DATABASE_URL: url, CRASH_AT: crashAt });
      const tables = (await query(url, "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n;
      const files = (await readdir(join(ROOT, "migrations"))).sort();
      // All or nothing: never a half-built database.
      expect([crashAt, tables === 0 || (await query(url, "SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name).join() === files.join()]).toEqual([crashAt, true]);
      if (tables > 0) await query(url, "INSERT INTO deleted_mids (mid) VALUES ('kept')");
      await start("migrate.ts", ROOT, { DATABASE_URL: url });
      expect((await query(url, "SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(files);
      expect((await query(url, "SELECT 1 FROM deleted_mids")).rowCount).toBe(tables > 0 ? 1 : 0);
      return killed;
    } finally {
      await query(adminUrl, `DROP DATABASE ${name} WITH (FORCE)`);
    }
  });
  expect(writes).toBeGreaterThan(5);
}, 60_000);
