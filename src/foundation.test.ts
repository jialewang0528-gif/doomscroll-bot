import { expect, test } from "vitest";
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
