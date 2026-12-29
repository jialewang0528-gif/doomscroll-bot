import { expect, test, vi } from "vitest";
import { parseConfig } from "./config.ts";
import { db, inTransaction } from "./db.ts";

test("missing settings stop startup and never print values", () => {
  const leaked = "short-secret";
  expect(() => parseConfig({ META_APP_SECRET: leaked })).toThrow(/DATABASE_URL/);
  try { parseConfig({ META_APP_SECRET: leaked }); } catch (error) { expect(String(error)).not.toContain(leaked); }
});

test("a failed transaction leaves nothing behind", async () => {
  await expect(inTransaction(async (client) => {
    await client.query("INSERT INTO deleted_mids (mid) VALUES ('x')");
    throw new Error("crash");
  })).rejects.toThrow("crash");
  expect((await db().query("SELECT 1 FROM deleted_mids")).rowCount).toBe(0);
});

test("the database refuses a second owner", async () => {
  await db().query("INSERT INTO owner (sender_id) VALUES ('1')");
  await expect(db().query("INSERT INTO owner (sender_id) VALUES ('2')")).rejects.toThrow(/duplicate key/);
});

test("a connection killed mid-transaction rejects, and the pool still works", async () => {
  await expect(inTransaction(async (client) => {
    await client.query("INSERT INTO deleted_mids (mid) VALUES ('killed')");
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    await db().query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await client.query("SELECT 1");
  })).rejects.toThrow();
  expect((await db().query("SELECT 1 FROM deleted_mids")).rowCount).toBe(0);
});

test("the test database counts characters like production, not bytes", async () => {
  const { rows } = await db().query("SELECT current_setting('server_encoding') AS encoding, length('火锅🔥') AS length");
  expect(rows[0]).toEqual({ encoding: "UTF8", length: 3 });
});

test("a blank optional setting counts as not set, and a blank required one is named", () => {
  const good = { ...process.env, GITHUB_TOKEN: "", DAILY_ITEM_CAP: " " };
  expect(parseConfig(good)).toMatchObject({ DAILY_ITEM_CAP: 50 });
  expect(parseConfig(good).GITHUB_TOKEN).toBeUndefined();
  expect(() => parseConfig({ ...good, CRON_SECRET: "" })).toThrow("Missing or invalid settings: CRON_SECRET");
});

test("the server checks its settings when it starts", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("CRON_SECRET", "");
  vi.resetModules();
  const { register } = await import("../instrumentation.ts");
  await expect(register()).rejects.toThrow("CRON_SECRET");
  vi.unstubAllEnvs();
  await expect(register()).resolves.toBeUndefined();
});
