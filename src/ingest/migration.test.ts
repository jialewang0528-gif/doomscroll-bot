import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { expect, inject, test } from "vitest";
import { migrate } from "../../scripts/migrate.ts";

const adminUrl = inject("adminUrl");
const migrations = new URL("../../migrations/", import.meta.url);
const OLD_INSERT = `INSERT INTO items (mid, attachment_index, content_key, kind, sent_at) VALUES ($1, 0, $2, 'ig_reel', $3)`;

test("003 records the message of every existing item, and of items that old code saves during and after it", async () => {
  const name = `m_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0`);
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  const before = await mkdtemp(join(tmpdir(), "before-003-"));
  const old = new pg.Client({ connectionString: url });
  try {
    await mkdir(before, { recursive: true });
    for (const file of ["001_init.sql", "002_search.sql"]) await copyFile(new URL(file, migrations), join(before, file));
    await migrate(url, pathToFileURL(`${before}/`));
    await old.connect();
    for (let n = 0; n < 500; n++) await old.query(OLD_INSERT, [`before${n}`, `k${n}`, new Date(1_767_000_000_000 + n)]);

    // An old server has saved an item but not committed it when the migration arrives, and saves another right after.
    await old.query("BEGIN");
    await old.query(OLD_INSERT, ["during", "during", new Date()]);
    const migrating = migrate(url, migrations);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await old.query("COMMIT");
    await old.query(OLD_INSERT, ["after", "after", new Date()]);
    expect(await migrating).toContain("003_item_messages.sql");
    await old.query("UPDATE items SET mid = 'taken-over', sent_at = now() WHERE mid = 'after'");

    const missing = await old.query(`SELECT i.mid FROM items i LEFT JOIN item_messages c
      ON c.item_id = i.id AND (c.mid, c.attachment_index, c.sent_at) = (i.mid, i.attachment_index, i.sent_at) WHERE c.mid IS NULL`);
    expect(missing.rows).toEqual([]);
    expect((await old.query("SELECT count(*)::int AS n FROM items")).rows[0].n).toBe(502);
    expect((await old.query("SELECT count(*)::int AS n FROM item_messages")).rows[0].n).toBe(503);
  } finally {
    await old.end();
    await rm(before, { recursive: true, force: true });
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
}, 30_000);
