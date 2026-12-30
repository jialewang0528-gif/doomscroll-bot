import type { Client } from "@modelcontextprotocol/client";
import { inspect } from "node:util";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { config } from "../config.ts";
import { db } from "../db.ts";
import { call, connect, JSON_HEADERS, KEY, LIST_TOOLS, raw, seed, startServer, typed } from "./harness.fixture.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;
const seen: string[] = [];
const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { seen.push(inspect(parts, { depth: 8 })); }));

const COLUMNS = {
  items: ["mid", "content_key", "blob_path", "source_url", "search_text"], messages: ["mid"], item_messages: ["mid"], owner: ["sender_id"],
  settings: ["key", "value"], replies: ["reply_key"], deleted_mids: ["mid"],
};
const marker = (table: string, column: string) => `leak-${table}-${column}`;

beforeAll(async () => {
  server = await startServer();
  client = await connect(server.url);
});
afterAll(() => { server.close(); spies.forEach((spy) => spy.mockRestore()); });

async function everyCall(id: string) {
  for (const [name, args] of [
    ["reels_list", {}], ["reels_list", { status: "failed" }], ["reels_list", { limit: 1 }], ["reels_search", { query: "findme" }], ["reels_search", { query: "findme leak" }],
    ["reels_search", { query: "owner" }], ["reels_get", { id }], ["reels_get", { id: "00000000-0000-4000-8000-000000000000" }], ["reels_get", { id: "x" }],
    ["reels_list", { cursor: "bad" }], ["nope", {}],
  ] as const) seen.push(await call(client, name, args).then((reply) => reply.text, String));
  const page = await call(client, "reels_list", { limit: 1 });
  const cursor = page.text.startsWith("{") ? (JSON.parse(page.text) as { next_cursor: string | null }).next_cursor : null;
  if (cursor) seen.push(Buffer.from(cursor, "base64url").toString());
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: `Bearer ${KEY}` }, { authorization: `Bearer ${KEY}`, host: "evil.example" }]) {
    for (const body of [LIST_TOOLS, "{bad", "[]"]) {
      const reply = await raw(server.url, { headers: { ...JSON_HEADERS, ...headers }, body });
      seen.push(JSON.stringify(reply.headers) + reply.body);
    }
  }
}

test("no internal column, setting, or environment value ever appears in a response, an error or a log line", async () => {
  const id = await seed({
    mid: marker("items", "mid"), blobPath: marker("items", "blob_path"), sourceUrl: `https://cdn.example/${marker("items", "source_url")}`,
    searchText: `findme ${marker("items", "search_text")}`, status: "failed", errorCode: "internal", caption: "findme",
    analysis: { runId: "leak-analysis-extra", title: "findme" } as object,
  });
  await db().query("UPDATE items SET content_key = $1", [marker("items", "content_key")]);
  await seed({ caption: "findme", sourceUrl: `https://www.instagram.com/reel/abc/?igsh=${marker("items", "source_url")}` });
  await typed("hello", "2026-12-28T20:00:00Z");
  await db().query("UPDATE messages SET mid = $1", [marker("messages", "mid")]);
  await db().query("UPDATE item_messages SET mid = $1 WHERE item_id = $2", [marker("item_messages", "mid"), id]);
  await db().query("INSERT INTO owner (sender_id) VALUES ($1)", [marker("owner", "sender_id")]);
  await db().query("INSERT INTO settings (key, value) VALUES ($1, $2)", [marker("settings", "key"), marker("settings", "value")]);
  await db().query("INSERT INTO replies (reply_key) VALUES ($1)", [marker("replies", "reply_key")]);
  await db().query("INSERT INTO deleted_mids (mid) VALUES ($1)", [marker("deleted_mids", "mid")]);

  // Every text column is either marked above or meant to be shown, so a new one has to be placed here on purpose.
  const { rows } = await db().query<{ t: string; c: string }>(`SELECT table_name AS t, column_name AS c FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type = 'text' ORDER BY 1, 2`);
  const shown = ["items.caption", "items.kind", "items.status", "items.error_code", "messages.text", "replies.outcome"];
  const marked = Object.entries(COLUMNS).flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`));
  expect(rows.map(({ t, c }) => `${t}.${c}`).sort()).toEqual([...shown, ...marked].sort());

  await everyCall(id);
  // Again with the database broken in two ways, and with the settings broken.
  await db().query("ALTER TABLE items RENAME COLUMN kind TO moved");
  await everyCall(id);
  await db().query("ALTER TABLE items RENAME COLUMN moved TO kind");
  const address = db().options.connectionString!;
  while (db().idleCount > 0) (await db().connect()).release(true);
  db().options.connectionString = address.replace(/\/[^/]*$/, "/leak-database-name");
  seen.push((await call(client, "reels_list")).text);
  db().options.connectionString = address;
  const good = config().MCP_KEY_SHA256;
  Object.defineProperty(config(), "MCP_KEY_SHA256", { configurable: true, get() { throw new Error(`leak-config ${good}`); } });
  seen.push(JSON.stringify(await raw(server.url, { headers: { ...JSON_HEADERS, authorization: `Bearer ${KEY}` }, body: LIST_TOOLS })));
  Object.defineProperty(config(), "MCP_KEY_SHA256", { configurable: true, writable: true, value: good });

  const everything = seen.join("\n");
  expect(everything).toContain("findme");
  expect(everything).toContain("mcp_read_failed");
  expect(everything).toContain("mcp_route_failed");
  expect(everything.match(/leak-[a-z_-]+/g)).toBeNull();
  const secrets = [KEY, good, ...Object.entries(config()).filter(([name]) => name !== "READ_PUBLIC_PAGES").map(([, value]) => value).filter((value) => typeof value === "string"), new URL(address).password + "@"];
  expect(secrets.length).toBeGreaterThan(9);
  for (const secret of secrets) expect(everything).not.toContain(secret);
}, 60_000);
