import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as fc from "fast-check";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, test, vi } from "vitest";
import { migrate } from "../../scripts/migrate.ts";
import { getItem, getTyped, listItems, searchItems } from "./queries.ts";

vi.setConfig({ testTimeout: 30_000 });

// The index is generated on every save, so an error in it would lose the reel. Its own UTF-8 database, like a hosted one.
const name = `s_${randomBytes(6).toString("hex")}`;
const adminUrl = inject("adminUrl");
const url = adminUrl.replace(/\/postgres$/, `/${name}`);
const root = join(import.meta.dirname, "../../migrations");
const pool = new pg.Pool({ connectionString: url, max: 4 });
let folder: string;
let before: unknown[];

async function admin(sql: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  await client.query(sql).finally(() => client.end());
}
const OLD_COLUMNS = "id, mid, caption, analysis, research, search_text, status, sent_at, updated_at, attempt";
const rowsNow = async () => (await pool.query(`SELECT ${OLD_COLUMNS} FROM items ORDER BY mid`)).rows;

beforeAll(async () => {
  await admin(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'`);
  folder = await mkdtemp(join(tmpdir(), "doomscroll-002-"));
  await copyFile(join(root, "001_init.sql"), join(folder, "001_init.sql"));
  await migrate(url, pathToFileURL(`${folder}/`));
  await pool.query(`INSERT INTO items (mid, attachment_index, content_key, kind, sent_at, caption, analysis, search_text)
    SELECT n::text, 0, n::text, 'ig_reel', now(), 'caption ' || n, jsonb_build_object('title', 'title ' || n), 'uses owner/claude-code' FROM generate_series(1, 300) n`);
  await pool.query("INSERT INTO messages (mid, text, sent_at) VALUES ('m', 'for my app', now())");
  before = await rowsNow();
});
afterAll(async () => {
  await pool.end();
  await admin(`DROP DATABASE ${name} WITH (FORCE)`);
  await rm(folder, { recursive: true, force: true });
});

/** Where Postgres gives up. */
const HARD = 1_048_575;
const words = (count: number, make: (n: number) => string) => Array.from({ length: count }, (_, n) => make(n)).join(" ");
const astral = (n: number) => String.fromCodePoint(0x20000 + (n % 40_000));

async function save(text: string, analysis: unknown = null, research: unknown = null): Promise<{ bytes: number; ms: number }> {
  const started = performance.now();
  // Saved the way intake does, then the way the workflow does.
  const { rows: [row] } = await pool.query(
    "INSERT INTO items (mid, attachment_index, content_key, kind, sent_at, caption) VALUES (gen_random_uuid(), 0, gen_random_uuid(), 'ig_reel', now(), $1) RETURNING id", [text]);
  const saved = await pool.query("UPDATE items SET search_text = $2, analysis = $3::jsonb, research = $4::jsonb WHERE id = $1 RETURNING pg_column_size(search || ''::tsvector) AS bytes",
    [row.id, text, JSON.stringify(analysis), JSON.stringify(research)]);
  const ms = performance.now() - started;
  await pool.query("INSERT INTO messages (mid, text, sent_at) VALUES (gen_random_uuid(), $1, now())", [text]);
  return { bytes: saved.rows[0].bytes, ms };
}

describe("002 on a database that already has reels", () => {
  test("keeps every row, indexes the old ones, and runs once", async () => {
    await copyFile(join(root, "002_search.sql"), join(folder, "002_search.sql"));
    expect(await migrate(url, pathToFileURL(`${folder}/`))).toEqual(["002_search.sql"]);
    expect(await migrate(url, pathToFileURL(`${folder}/`))).toEqual([]);
    expect(await rowsNow()).toEqual(before);
    const found = await pool.query("SELECT 1 FROM items WHERE search @@ websearch_to_tsquery('english', '\"claude code\"')");
    expect(found.rowCount).toBe(300);
  });
});

describe("saving never fails because of the index", () => {
  // Postgres stores a repeated word once, so each name is a part of the text that nothing else in the index uses.
  const part = (text: string, n: number) => text.slice(200_000 + n * 5_000, 200_000 + (n + 1) * 5_000).toWellFormed();
  const manyNames = (text: string) => ({ title: text, mentions: Array.from({ length: 50 }, (_, n) => ({ name: part(text, n) })) });
  const manyRepos = (text: string) => ({ findings: Array.from({ length: 50 }, (_, n) => ({ repos: [{ fullName: part(text, n + 50) }] })) });

  test.each<[string, () => string]>([
    ["different four-byte words", () => words(200_000, (n) => astral(n) + astral(n * 7) + astral(n * 13))],
    ["long different words", () => words(2_000, (n) => astral(n).repeat(500) + n)],
    ["long different compounds", () => words(2_000, (n) => `${astral(2 * n).repeat(250)}-${astral(2 * n + 1).repeat(250)}`)],
    ["short different words", () => words(300_000, (n) => n.toString(36))],
    ["one word of 1.5 million letters", () => "a".repeat(1_500_000)],
    ["Chinese", () => words(20_000, (n) => String.fromCodePoint(0x4e00 + n)).replaceAll(" ", "").repeat(10)],
    ["separators only", () => "-".repeat(500_000)],
    ["letters and separators", () => "a-".repeat(300_000)],
    ["letters that grow in lower case", () => words(100_000, (n) => "\u0130".repeat(3) + n)],
    ["links", () => words(20_000, (n) => `https://github.com/o${n}/r.${n}?a=${n}&b#c`)],
  ])("%s, in every column at once", async (_name, make) => {
    const text = make();
    const { bytes, ms } = await save(text, manyNames(text), manyRepos(text));
    expect(bytes).toBeLessThan(HARD * 0.6);
    // Intake gives each statement 3 seconds.
    expect(ms).toBeLessThan(3_000);
  });

  test.each<[string, unknown]>([
    ["null", null], ["a string", "x"], ["a number", 5], ["true", true], ["an empty list", []], ["a list of lists", [[["x"]]]], ["an empty object", {}],
    ["wrong types", { title: { a: [1] }, mentions: "x", findings: 7 }],
    ["mixed lists", { title: [1], mentions: [null, 1, "x", [], { name: null }, { name: { a: 1 } }], findings: [null, { repos: 3 }, { repos: [null, { fullName: [] }] }] }],
  ])("%s as saved JSON", async (_name, value) => {
    await save("text", value, value);
  });

  test("any text and any JSON", async () => {
    const text = fc.string({ unit: "binary", maxLength: 300 }).map((s) => s.replaceAll("\0", "").toWellFormed());
    const json = fc.jsonValue({ stringUnit: "grapheme" }).filter((value) => !JSON.stringify(value).includes("\\u0000"));
    await fc.assert(fc.asyncProperty(text, json, json, async (body, a, r) => {
      await save(body, { title: a, mentions: a }, { findings: r });
      await save(body, a, r);
    }), { numRuns: 300 });
  });
});

describe("queries stay on their indexes as the collection grows", () => {
  type Plan = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Actual Loops": number; "Rows Removed by Join Filter"?: number; Plans?: Plan[] };
  const flatten = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(flatten)];

  async function plansOf(run: (client: pg.PoolClient) => Promise<unknown>): Promise<Plan[]> {
    const plans: Plan[] = [];
    // Stands in for the client, and explains each query instead of returning its rows.
    const explain = { query: async (sql: string, values: unknown[]) => {
      const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values);
      plans.push(...flatten(rows[0]["QUERY PLAN"][0].Plan as Plan));
      return { rows: [] };
    } };
    await run(explain as unknown as pg.PoolClient);
    return plans;
  }

  beforeAll(async () => {
    for (const file of await readdir(root)) await copyFile(join(root, file), join(folder, file));
    await migrate(url, pathToFileURL(`${folder}/`));
    await pool.query("TRUNCATE items, item_messages, messages");
    await pool.query(`INSERT INTO items (mid, attachment_index, content_key, kind, sent_at, search_text)
      SELECT n::text, 0, n::text, 'ig_reel', '2026-12-29'::timestamptz - n * interval '1 hour', 'word' || n % 500 FROM generate_series(1, 10000) n`);
    await pool.query("INSERT INTO messages (mid, text, sent_at) SELECT mid, CASE WHEN n % 10 = 0 THEN 'for my app' ELSE 'note' || n END, sent_at FROM (SELECT *, mid::int AS n FROM items) i");
    await pool.query("VACUUM ANALYZE");
  });

  test("search reads the word indexes and does not compare every reel with every message", async () => {
    for (const anyWord of [false, true]) {
      const plans = await plansOf((client) => searchItems(client, { query: "word7 app", anyWord, limit: 21 }));
      expect(plans.map((plan) => plan["Index Name"])).toEqual(expect.arrayContaining(["items_search", "messages_search"]));
      expect(Math.max(...plans.map((plan) => (plan["Rows Removed by Join Filter"] ?? 0) * plan["Actual Loops"]))).toBeLessThan(10_000);
      expect(Math.max(...plans.map((plan) => plan["Actual Loops"]))).toBeLessThan(5_000);
    }
  });

  test("list and get never read a whole table", async () => {
    const id = (await pool.query("SELECT id FROM items LIMIT 1")).rows[0].id;
    const plans = await plansOf(async (client) => {
      await listItems(client, { limit: 21 });
      await listItems(client, { limit: 21, after: { id, sentAt: "2026-01-01T00:00:00.000000Z" } });
      await getItem(client, id);
      await getTyped(client, id);
    });
    expect(plans.filter((plan) => plan["Node Type"] === "Seq Scan")).toEqual([]);
  });
});
