import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv, promisify } from "node:util";
import pg from "pg";
import { describe, expect, inject, onTestFinished, test, vi } from "vitest";
import { migrate, migrationUrl } from "../../scripts/migrate.ts";
import { addMissingSecrets, ENV_FILE, KEY_FILE } from "../../scripts/new-secrets.ts";
import { parseConfig } from "../config.ts";

vi.setConfig({ testTimeout: 30_000 });

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "../..");
const NAMES = ["META_VERIFY_TOKEN", "PAIRING_CODE", "TOKEN_ENCRYPTION_KEY", "CRON_SECRET", "MCP_KEY_SHA256"];

async function folder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "doomscroll-scripts-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const env = async (dir: string) => parseEnv(await readFile(join(dir, ENV_FILE), "utf8"));
const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("new-secrets", () => {
  test("makes every random secret, valid for the app, in files only the owner can read", async () => {
    const dir = await folder();
    const { added } = await addMissingSecrets(dir);
    expect(added.sort()).toEqual([...NAMES].sort());
    const made = await env(dir);
    parseConfig({ ...made, DATABASE_URL: "postgres://x", META_APP_SECRET: "x".repeat(16), IG_ACCOUNT_ID: "1", GEMINI_API_KEY: "x".repeat(16) });
    const key = (await readFile(join(dir, KEY_FILE), "utf8")).trim();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.MCP_KEY_SHA256).toBe(createHash("sha256").update(key).digest("hex"));
    expect(await readFile(join(dir, ENV_FILE), "utf8")).not.toContain(key);
    expect([await mode(join(dir, ENV_FILE)), await mode(join(dir, KEY_FILE))]).toEqual([0o600, 0o600]);
  });

  test("a second run changes nothing", async () => {
    const dir = await folder();
    await addMissingSecrets(dir);
    const files = () => Promise.all([ENV_FILE, KEY_FILE].map((name) => readFile(join(dir, name), "utf8")));
    const before = await files();
    expect((await addMissingSecrets(dir)).added).toEqual([]);
    expect(await files()).toEqual(before);
  });

  test("keeps what is there, fills blanks, and tightens a loose file", async () => {
    const dir = await folder();
    const mine = "# mine\nexport CRON_SECRET='keep me please 123'\nPAIRING_CODE=\nDATABASE_URL=postgres://u:p@h/d";
    await writeFile(join(dir, ENV_FILE), mine, { mode: 0o644 });
    await chmod(join(dir, ENV_FILE), 0o644);
    const { added, kept } = await addMissingSecrets(dir);
    expect(kept).toEqual(["CRON_SECRET"]);
    expect(added).toContain("PAIRING_CODE");
    expect((await readFile(join(dir, ENV_FILE), "utf8")).startsWith(`${mine}\n`)).toBe(true);
    expect(await env(dir)).toMatchObject({ CRON_SECRET: "keep me please 123", DATABASE_URL: "postgres://u:p@h/d", PAIRING_CODE: expect.stringMatching(/^[0-9a-f]{24}$/) });
    expect(await mode(join(dir, ENV_FILE))).toBe(0o600);
  });

  test("a saved hash is never replaced, and a key file without a hash is reused", async () => {
    const dir = await folder();
    await writeFile(join(dir, ENV_FILE), `MCP_KEY_SHA256=${"a".repeat(64)}\n`);
    await addMissingSecrets(dir);
    expect((await env(dir)).MCP_KEY_SHA256).toBe("a".repeat(64));
    await expect(stat(join(dir, KEY_FILE))).rejects.toThrow("ENOENT");

    const other = await folder();
    const key = randomBytes(32).toString("base64url");
    await writeFile(join(other, KEY_FILE), `${key}\n`, { mode: 0o644 });
    await addMissingSecrets(other);
    expect((await env(other)).MCP_KEY_SHA256).toBe(createHash("sha256").update(key).digest("hex"));
    expect(await mode(join(other, KEY_FILE))).toBe(0o600);
  });

  test("a key file that holds something else is refused, and a lost one is explained", async () => {
    const cli = (dir: string) => run(process.execPath, [join(ROOT, "scripts/new-secrets.ts")], { cwd: dir }).then(({ stdout }) => stdout, (error: { stderr: string }) => error.stderr);
    const dir = await folder();
    await writeFile(join(dir, KEY_FILE), "half-a-key\n");
    expect(await cli(dir)).toBe("Stopped: .env.mcp-key.local does not hold a key from this script. Delete it and run this again.\n");
    await expect(stat(join(dir, ENV_FILE))).rejects.toThrow("ENOENT");
    await rm(join(dir, KEY_FILE));
    expect(await cli(dir)).toMatch(/Add custom connector[\s\S]*Name: +Authorization\n +Value: +Bearer KEY .*\.env\.mcp-key\.local/);
    await rm(join(dir, KEY_FILE));
    expect(await cli(dir)).toContain("delete the MCP_KEY_SHA256 line from .env.local and run this again");
  });

  test("run from the terminal, it prints names and no secret", async () => {
    const dir = await folder();
    const { stdout, stderr } = await run(process.execPath, [join(ROOT, "scripts/new-secrets.ts")], { cwd: dir });
    for (const name of NAMES) expect(stdout).toContain(name);
    const secrets = [...Object.values(await env(dir)), (await readFile(join(dir, KEY_FILE), "utf8")).trim()];
    expect(secrets).toHaveLength(6);
    for (const secret of secrets) expect(stdout + stderr).not.toContain(secret);
  });

  test("git ignores both files, and .env.example lists every setting with no value", async () => {
    const { stdout } = await run("git", ["check-ignore", ENV_FILE, KEY_FILE, `${ENV_FILE}.tmp`, `${KEY_FILE}.tmp`], { cwd: ROOT });
    expect(stdout.trim().split("\n")).toHaveLength(4);
    const example = parseEnv(await readFile(join(ROOT, ".env.example"), "utf8"));
    const settings = (await readFile(join(ROOT, "src/config.ts"), "utf8")).match(/^ {2}[A-Z][A-Z0-9_]+(?=:)/gm)!.map((name) => name.trim());
    // Only the scripts read these three, so the app's own settings do not list them.
    expect(Object.keys(example).sort()).toEqual([...new Set([...settings, "DATABASE_URL_UNPOOLED", "META_APP_ID", "APP_URL"])].sort());
    expect(Object.values(example).join("")).toBe("");
  });
});

describe("migrate", () => {
  async function emptyDatabase(options = "") {
    const name = `m_${randomBytes(6).toString("hex")}`;
    const adminUrl = inject("adminUrl");
    const query = async (url: string, sql: string) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      return client.query(sql).finally(() => client.end());
    };
    await query(adminUrl, `CREATE DATABASE ${name} ${options}`);
    onTestFinished(async () => { await query(adminUrl, `DROP DATABASE ${name} WITH (FORCE)`); });
    const url = adminUrl.replace(/\/postgres$/, `/${name}`);
    return { url, rows: async (sql: string) => (await query(url, sql)).rows };
  }
  async function migrations(files: Record<string, string>) {
    const dir = await folder();
    const write = async (more: Record<string, string>) => {
      for (const [name, sql] of Object.entries(more)) await writeFile(join(dir, name), sql);
    };
    await write(files);
    return { url: pathToFileURL(`${dir}/`), dir, write };
  }
  const ran = "SELECT name FROM schema_migrations ORDER BY name";

  test("the real migrations apply once, then a second run does nothing", async () => {
    const { url, rows } = await emptyDatabase();
    const real = pathToFileURL(`${ROOT}/migrations/`);
    expect(await migrate(url, real)).toContain("001_init.sql");
    expect(await migrate(url, real)).toEqual([]);
    expect(await rows("SELECT 1 FROM items")).toEqual([]);
  });

  test("the direct address is used when it is set", () => {
    expect(migrationUrl({ DATABASE_URL: "pooled", DATABASE_URL_UNPOOLED: "direct" })).toBe("direct");
    expect(migrationUrl({ DATABASE_URL: "pooled", DATABASE_URL_UNPOOLED: "" })).toBe("pooled");
    expect(() => migrationUrl({})).toThrow("run: node --env-file=.env.local scripts/migrate.ts");
  });

  test("a database that is not UTF-8 is refused before anything is created", async () => {
    const { url, rows } = await emptyDatabase("TEMPLATE template0 ENCODING 'SQL_ASCII' LOCALE_PROVIDER libc LOCALE 'C'");
    await expect(migrate(url, pathToFileURL(`${ROOT}/migrations/`))).rejects.toThrow("This database uses SQL_ASCII, not UTF8. Create one with ENCODING 'UTF8' and use its address instead.");
    expect(await rows("SELECT 1 FROM pg_tables WHERE schemaname = 'public'")).toEqual([]);
  });

  test("many at once still apply each file exactly once", async () => {
    const { url, rows } = await emptyDatabase();
    const { url: files } = await migrations({ "001_a.sql": "CREATE TABLE a (n int); SELECT pg_sleep(0.1)", "002_b.sql": "INSERT INTO a VALUES (1)" });
    const results = await Promise.all(Array.from({ length: 8 }, () => migrate(url, files)));
    expect(results.filter((names) => names.length > 0)).toEqual([["001_a.sql", "002_b.sql"]]);
    expect(await rows("SELECT n FROM a")).toEqual([{ n: 1 }]);
  });

  test("a failure undoes the whole run, and a fixed file then works", async () => {
    const { url, rows } = await emptyDatabase();
    const { url: files, write } = await migrations({ "001_a.sql": "CREATE TABLE a (n int)", "002_b.sql": "CREATE TABLE b (n int); SELECT nope" });
    await expect(migrate(url, files)).rejects.toThrow("nope");
    expect(await rows("SELECT to_regclass('a') AS a, to_regclass('schema_migrations') AS s")).toEqual([{ a: null, s: null }]);
    await write({ "002_b.sql": "CREATE TABLE b (n int)" });
    expect(await migrate(url, files)).toEqual(["001_a.sql", "002_b.sql"]);
  });

  test("an edited, removed or slipped-in old file is refused, a new one at the end is not", async () => {
    const { url, rows } = await emptyDatabase();
    const { url: files, dir, write } = await migrations({ "002_a.sql": "CREATE TABLE a (n int)", "003_b.sql": "CREATE TABLE b (n int)" });
    await migrate(url, files);
    await copyFile(join(dir, "003_b.sql"), join(dir, "kept"));

    await write({ "003_b.sql": "CREATE TABLE b (n int) ", "004_c.sql": "CREATE TABLE c (n int)" });
    await expect(migrate(url, files)).rejects.toThrow("003_b.sql was edited after it ran");
    await rm(join(dir, "003_b.sql"));
    await expect(migrate(url, files)).rejects.toThrow("no longer match that order");
    await copyFile(join(dir, "kept"), join(dir, "003_b.sql"));
    await write({ "001_early.sql": "SELECT 1" });
    await expect(migrate(url, files)).rejects.toThrow("no longer match that order");
    expect(await rows(ran)).toEqual([{ name: "002_a.sql" }, { name: "003_b.sql" }]);
    await rm(join(dir, "001_early.sql"));
    expect(await migrate(url, files)).toEqual(["004_c.sql"]);
  });

  test("from the terminal, a bad connection string is not printed", async () => {
    const script = join(ROOT, "scripts/migrate.ts");
    for (const url of ["", "postgres://u:hunter2-secret@127.0.0.1:1/x", "postgres://u:hunter2-secret@[bad/x"]) {
      const failed = await run(process.execPath, [script], { env: { ...process.env, DATABASE_URL: url, DATABASE_URL_UNPOOLED: "" } }).then(() => null, (error: { stdout: string; stderr: string }) => error);
      expect(failed?.stderr).toMatch(/^Migration failed: /);
      expect(failed!.stdout + failed!.stderr).not.toContain("hunter2");
    }
    const { url } = await emptyDatabase();
    expect((await run(process.execPath, [script], { env: { ...process.env, DATABASE_URL: "postgres://u:p@127.0.0.1:1/pooled", DATABASE_URL_UNPOOLED: url } })).stdout).toMatch(/^Applied: 001_init.sql/);
  });
});
