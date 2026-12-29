import type { Client } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { call, connect, finding, JSON_HEADERS, KEY, raw, repo, seed, startServer, typed } from "./harness.fixture.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;
let id: string;
let before: string;
const log = vi.spyOn(console, "error").mockImplementation(() => {});
const DETAIL = /at .*\.(ts|js):\d|node_modules|SELECT |sqlstate|postgres|ECONN|TypeError|syntax error|relation "|column "/i;
const TABLES = ["items", "item_messages", "messages", "owner", "settings", "replies", "deleted_mids"];
const snapshot = async () => JSON.stringify(await Promise.all(TABLES.map(async (table) =>
  (await db().query(`SELECT t::text AS row, xmin::text FROM ${table} t ORDER BY 1`)).rows)));

beforeAll(async () => {
  server = await startServer();
  client = await connect(server.url);
  id = await seed({ caption: "claude", research: { findings: [finding("x", "likely", [repo("a/b")])], howToUse: null } });
  await typed("note", "2026-12-28T20:00:30Z");
  await db().query("INSERT INTO owner (sender_id) VALUES ('1'); INSERT INTO settings (key, value) VALUES ('t', 'x'); INSERT INTO replies (reply_key) VALUES ('r'); INSERT INTO deleted_mids (mid) VALUES ('m')");
  before = await snapshot();
});
afterAll(() => server.close());
beforeEach(() => { log.mockClear(); });

const NAMES = ["reels_list", "reels_search", "reels_get"] as const;
const anyText = fc.oneof(fc.string({ unit: "binary" }), fc.string({ unit: "grapheme" }), fc.string({ minLength: 5_000, maxLength: 20_000 }),
  fc.array(fc.constantFrom("claude", "-", "\"", "or", "OR", "&", "|", "!", "<->", ":*", "(", ")", "'", "\\", "%", "_", "/", ".", "@", "火锅", "é", "😀", "\u202e", "\u200b", "$1", ";--"), { maxLength: 30 }).map((parts) => parts.join(" ")),
  fc.array(fc.constantFrom("a", "-", ".", "/", "@", "火", "\"", "'", "\\", ":", "&", "|", "!"), { maxLength: 60 }).map((parts) => parts.join("")));
const anyDate = fc.oneof(fc.date({ noInvalidDate: true }).map((date) => date.toISOString()), fc.constantFrom("2026-12-28T00:00:00-05:00", "2999-12-31T23:59:59+14:00", "2000-01-01T00:00:00Z", "+275760-09-13T00:00:00Z", "2026-12-28T24:00:00Z", "2026-12-28T23:59:60Z", "2026-12-28T00:00:00+99:99", "2026-12-28T00:00:00.123456789Z"));
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const anyCursor = fc.oneof(fc.base64String(), fc.jsonValue().map(encoded), fc.record({
  sentAt: fc.oneof(anyDate, fc.constant("2026-12-28T20:00:00.000000Z"), fc.constant("2999-12-31T23:59:59.999999Z")), id: fc.oneof(fc.uuid(), fc.string()),
  rank: fc.oneof(fc.double(), fc.constantFrom(1e308, 5e-324, -0)), anyWord: fc.boolean(), query: fc.string(),
}, { requiredKeys: ["sentAt", "id"] }).map(encoded));
const args = fc.oneof(
  fc.record({ status: fc.constantFrom("ready", "failed", "nope"), sent_after: anyDate, sent_before: anyDate, limit: fc.oneof(fc.integer(), fc.double(), fc.integer({ min: 1, max: 50 })), cursor: anyCursor }, { requiredKeys: [] }),
  fc.record({ query: anyText, limit: fc.integer({ min: 1, max: 50 }), cursor: anyCursor }, { requiredKeys: ["query"] }),
  fc.record({ id: fc.oneof(fc.uuid(), anyText) }),
  fc.dictionary(fc.constantFrom("id", "query", "limit", "cursor", "status", "sent_after", "extra", "__proto__"), fc.oneof(fc.jsonValue(), anyText)),
);

test("any arguments: an answer or a clear refusal, never a database error, a leak or a write", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...NAMES), args, async (name, input) => {
    const { isError, text } = await call(client, name, input);
    expect(text.length).toBeLessThanOrEqual(name === "reels_get" ? 80_000 : 25_000);
    if (isError) expect(text).toMatch(/Invalid arguments|cursor is not valid|No reel has that id/);
    if (isError) expect(text).not.toMatch(DETAIL);
    if (!isError) expect(JSON.parse(text)).toHaveProperty("note");
  }), { numRuns: 700 });
  expect(log.mock.calls).toEqual([]);
  expect(await snapshot()).toBe(before);
}, 90_000);

test("any search text is accepted once it passes the length rule", async () => {
  await fc.assert(fc.asyncProperty(anyText, async (text) => {
    const query = text.replace(/[\0-\x1f\x7f]/g, " ").trim().slice(0, 200).trim();
    fc.pre(query.length > 0);
    expect(await call(client, "reels_search", { query })).toMatchObject({ isError: false });
  }), { numRuns: 400 });
}, 90_000);

test("any request body or JSON-RPC: no 500, no detail, no write, and always no-store", async () => {
  const method = fc.oneof(fc.constantFrom("tools/call", "tools/list", "initialize", "ping", "resources/list", "server/discover", "notifications/initialized", "subscriptions/listen", "logging/setLevel", "completion/complete", "tasks/get"), fc.string());
  const message = fc.record({
    jsonrpc: fc.oneof(fc.constant("2.0"), fc.jsonValue()), id: fc.oneof(fc.integer(), fc.string(), fc.jsonValue()), method,
    params: fc.oneof(fc.jsonValue(), fc.record({ name: fc.oneof(fc.constantFrom<string>(...NAMES), fc.string()), arguments: args })),
  }, { requiredKeys: [] });
  const body = fc.oneof(message.map((m) => JSON.stringify(m)), fc.array(message, { maxLength: 4 }).map((m) => JSON.stringify(m)), fc.json(), anyText);
  const headers = fc.record({
    "content-type": fc.constantFrom("application/json", "application/json; charset=utf-8", "text/plain", ""),
    accept: fc.constantFrom("application/json, text/event-stream", "application/json", "*/*", "text/html"),
    "mcp-protocol-version": fc.constantFrom("2025-11-25", "2026-07-28", "1999-01-01", "x"),
    "mcp-session-id": fc.constantFrom("abc", ""), "last-event-id": fc.constant("1"),
  }, { requiredKeys: ["content-type", "accept"] });
  await fc.assert(fc.asyncProperty(body, fc.oneof(fc.constant(JSON_HEADERS), headers), async (text, extra) => {
    const reply = await raw(server.url, { headers: { ...extra, authorization: `Bearer ${KEY}` }, body: text });
    expect(reply.status).toBeLessThan(500);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.body.length).toBeLessThan(200_000);
    expect(reply.body).not.toMatch(DETAIL);
  }), { numRuns: 700 });
  expect(new Set(log.mock.calls.map(String))).not.toContain("mcp_route_failed");
  expect(await snapshot()).toBe(before);
}, 90_000);

test("any stored text stays inside the untrusted part, in every tool", async () => {
  const mark = "ZQX";
  const poison = anyText.map((text) => mark + text.replaceAll("\0", "").toWellFormed().slice(0, 100));
  const shape = fc.record({ title: poison, summary: poison, speech: poison, onScreenText: poison, step: poison, name: poison, url: poison, caption: poison, web: poison, signal: poison, how: poison, repoName: poison });
  try {
    await fc.assert(fc.asyncProperty(shape, async (p) => {
      const reel = await seed({
        caption: p.caption, kind: "ig_reel",
        analysis: { title: p.title, summary: p.summary, speech: p.speech, onScreenText: p.onScreenText, steps: [p.step], mentions: [{ name: p.name, kind: "github_repo", urlSeen: p.url }] },
        research: { findings: [{ mention: p.name, match: "likely", webSummary: p.web, sources: [p.url], repos: [repo(p.repoName, { description: p.web, signals: [p.signal] })] }], howToUse: p.how },
      });
      const { text } = await call(client, "reels_get", { id: reel });
      const { untrusted_reel_content: quoted, ...trusted } = JSON.parse(text) as Record<string, unknown>;
      expect(JSON.stringify(quoted)).toContain(mark);
      expect(JSON.stringify(trusted)).not.toContain(mark);
      for (const page of [await call(client, "reels_list", { limit: 1 }), await call(client, "reels_search", { query: "ZQX or claude" })]) {
        const { reels, ...top } = JSON.parse(page.text) as { reels: Record<string, unknown>[] };
        expect(JSON.stringify([top, reels.map(({ untrusted_reel_content: _, ...row }) => row)])).not.toContain(mark);
      }
      await db().query("DELETE FROM items WHERE id = $1", [reel]);
    }), { numRuns: 100 });
  } finally {
    await db().query("DELETE FROM items WHERE id <> $1", [id]);
  }
}, 90_000);
