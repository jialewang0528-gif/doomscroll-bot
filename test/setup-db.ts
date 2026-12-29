import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, inject } from "vitest";
import { db } from "../src/db.ts";

// Each test file gets its own empty, migrated database, so files can run in parallel.
const name = `t_${randomBytes(6).toString("hex")}`;
const adminUrl = inject("adminUrl");

async function admin(sql: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  await client.query(sql).finally(() => client.end());
}

Object.assign(process.env, {
  DATABASE_URL: adminUrl.replace(/\/postgres$/, `/${name}`),
  META_APP_SECRET: "test-meta-app-secret-value",
  META_VERIFY_TOKEN: "test-verify-token-value",
  IG_ACCOUNT_ID: "17840000000000001",
  PAIRING_CODE: "test-pairing-code-value",
  GEMINI_API_KEY: "test-gemini-key-value",
  MCP_KEY_SHA256: "0".repeat(64),
  TOKEN_ENCRYPTION_KEY: "1".repeat(64),
  CRON_SECRET: "test-cron-secret-value",
});

await admin(`CREATE DATABASE ${name}`);
const migrations = new URL("../migrations/", import.meta.url);
for (const file of (await readdir(migrations)).sort()) await db().query(await readFile(new URL(file, migrations), "utf8"));

afterAll(async () => {
  await db().end();
  await admin(`DROP DATABASE ${name} WITH (FORCE)`);
});
