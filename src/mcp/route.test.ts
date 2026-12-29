import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect as tcp } from "node:net";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import * as route from "../../app/api/mcp/route.ts";
import { config } from "../config.ts";
import { db } from "../db.ts";
import { allowedHosts, isAuthorized } from "./auth.ts";
import { call, connect, JSON_HEADERS, KEY, LIST_TOOLS, raw, seed, startServer, type RawReply } from "./harness.fixture.ts";

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { server = await startServer(); });
afterAll(() => server.close());

const AUTH = { authorization: `Bearer ${KEY}` };
const flipped = KEY.replace(/[a-zA-Z]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

function expectBare401({ status, headers, body }: RawReply) {
  expect(status).toBe(401);
  expect(body).toBe("");
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["www-authenticate"]).toBeUndefined();
  expect(headers["access-control-allow-origin"]).toBeUndefined();
}

describe("the key", () => {
  test("the right key is let in", async () => {
    const reply = await raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH }, body: LIST_TOOLS });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain("reels_list");
    expect(reply.headers["cache-control"]).toBe("no-store");
  });

  test.each<[string, Record<string, string | string[]>]>([
    ["no header", {}],
    ["an empty header", { authorization: "" }],
    ["the scheme alone", { authorization: "Bearer" }],
    ["the scheme and a space", { authorization: "Bearer " }],
    ["the key with no scheme", { authorization: KEY }],
    ["Basic", { authorization: `Basic ${Buffer.from(`x:${KEY}`).toString("base64")}` }],
    ["another scheme with the right key", { authorization: `Token ${KEY}` }],
    ["a lowercase scheme", { authorization: `bearer ${KEY}` }],
    ["an uppercase scheme", { authorization: `BEARER ${KEY}` }],
    ["two spaces", { authorization: `Bearer  ${KEY}` }],
    ["a tab", { authorization: `Bearer\t${KEY}` }],
    ["a space inside the key", { authorization: `Bearer ${KEY.slice(0, 20)} ${KEY.slice(20)}` }],
    ["something after the key", { authorization: `Bearer ${KEY} x` }],
    ["the key in the wrong case", { authorization: `Bearer ${flipped}` }],
    ["one character short", { authorization: `Bearer ${KEY.slice(0, -1)}` }],
    ["one character long", { authorization: `Bearer ${KEY}A` }],
    ["padding", { authorization: `Bearer ${KEY}=` }],
    ["quotes", { authorization: `Bearer "${KEY}"` }],
    ["the hash in place of the key", { authorization: `Bearer ${createHash("sha256").update(KEY).digest("hex")}` }],
    ["43 wrong characters", { authorization: `Bearer ${"A".repeat(43)}` }],
    ["a very long key", { authorization: `Bearer ${KEY.repeat(200)}` }],
    ["non-ASCII", { authorization: `Bearer ${KEY.slice(0, -1)}\u00e9` }],
    ["the key twice in one header", { authorization: `Bearer ${KEY}, Bearer ${KEY}` }],
    ["two headers, wrong then right", { authorization: ["Bearer wrong", `Bearer ${KEY}`] }],
    ["two headers, right then wrong", { authorization: [`Bearer ${KEY}`, "Bearer wrong"] }],
    ["the key in other headers", { "x-api-key": KEY, cookie: `authorization=Bearer ${KEY}`, "proxy-authorization": `Bearer ${KEY}` }],
  ])("%s is a bare 401", async (_name, headers) => {
    expectBare401(await raw(server.url, { headers: { ...JSON_HEADERS, ...headers }, body: LIST_TOOLS }));
  });

  test("a key in the URL is refused, alone or beside a good header", async () => {
    for (const query of [`?key=${KEY}`, `?access_token=${KEY}`, `?authorization=Bearer%20${KEY}`]) {
      expectBare401(await raw(server.url + query, { headers: JSON_HEADERS, body: LIST_TOOLS }));
      expectBare401(await raw(server.url + query, { headers: { ...JSON_HEADERS, ...AUTH }, body: LIST_TOOLS }));
    }
  });

  test.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "POST"])("%s without a key is a bare 401", async (method) => {
    expectBare401(await raw(server.url, { method, headers: JSON_HEADERS }));
  });

  test("is checked before the body, host, or anything else", async () => {
    expectBare401(await raw(server.url, { headers: JSON_HEADERS, body: "{not json" }));
    expectBare401(await raw(server.url, { headers: { ...JSON_HEADERS, host: "evil.example" }, body: LIST_TOOLS }));
    expectBare401(await raw(server.url, { headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: "x" }));
  });

  test("is refused before the body has even arrived", async () => {
    const status = await new Promise((resolve, reject) => {
      const req = httpRequest(server.url, { method: "POST", headers: { ...JSON_HEADERS, "transfer-encoding": "chunked" } }, (res) => resolve(res.statusCode));
      req.on("error", reject).write("{");
    });
    expect(status).toBe(401);
  });

  test("never throws, even on a broken saved hash", () => {
    const request = new Request("http://localhost/api/mcp", { headers: AUTH });
    for (const hash of ["", "zz", "ab", "0".repeat(63), "0".repeat(128)]) expect(isAuthorized(request, hash)).toBe(false);
  });
});

describe("host and origin", () => {
  const status = async (headers: Record<string, string>) =>
    (await raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH, ...headers }, body: LIST_TOOLS })).status;

  test("an unknown host or origin is refused, Claude and no origin are fine", async () => {
    expect(await status({ host: "evil.example" })).toBe(403);
    expect(await status({ origin: "https://evil.example" })).toBe(403);
    expect(await status({ origin: "null" })).toBe(403);
    expect(await status({ origin: "https://claude.ai.evil.example" })).toBe(403);
    expect(await status({ origin: "https://claude.ai" })).toBe(200);
    expect(await status({})).toBe(200);
  });

  test("hosts come from Vercel's own variables, or are localhost only", () => {
    expect(allowedHosts({ VERCEL_PROJECT_PRODUCTION_URL: "bot.example", VERCEL_URL: "bot-abc.vercel.app" })).toEqual(["bot.example", "bot-abc.vercel.app"]);
    expect(allowedHosts({ VERCEL_URL: "" })).toContain("localhost");
    expect(allowedHosts({ VERCEL_PROJECT_PRODUCTION_URL: "bot.example" })).not.toContain("localhost");
  });
});

describe("with the key", () => {
  test.each(["GET", "DELETE", "OPTIONS", "PUT", "PATCH", "HEAD"])("%s is 405 with no body", async (method) => {
    const reply = await raw(server.url, { method, headers: AUTH });
    expect(reply.status).toBe(405);
    expect(reply.headers.allow).toBe("POST");
    expect(reply.body).toBe("");
    expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
  });

  test("bad JSON and a wrong content type are client errors", async () => {
    expect((await raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH }, body: "{not json" })).status).toBe(400);
    expect((await raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH, "content-type": "text/plain" }, body: LIST_TOOLS })).status).toBe(415);
  });

  test("a body over 256 KB is refused while it is still being sent", async () => {
    let sent = 0;
    const status = await new Promise((resolve) => {
      const socket = tcp(server.port, "127.0.0.1", () => {
        socket.write(`POST /api/mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`);
        // Never sends the final chunk, so only a streaming limit can answer.
        const timer = setInterval(() => { sent += 16_384; socket.write(`4000\r\n${" ".repeat(16_384)}\r\n`); }, 1);
        socket.once("data", (data) => { clearInterval(timer); socket.destroy(); resolve(Number(/^HTTP\/1.1 (\d+)/.exec(String(data))?.[1])); });
        socket.on("error", () => clearInterval(timer));
      });
    });
    expect(status).toBe(413);
    expect(sent).toBeLessThan(4 * 1024 * 1024);
  });

  test("a body just under the limit is read", async () => {
    const reply = await raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH }, body: LIST_TOOLS + " ".repeat(256 * 1024 - LIST_TOOLS.length) });
    expect(reply.status).toBe(200);
  });

  test("a stuck request is stopped, but only after the longest retry could finish", () => {
    expect(route.maxDuration).toBe(30);
  });

  test("concurrent requests each get their own server", async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, () => raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH }, body: LIST_TOOLS })));
    expect(replies.every((reply) => reply.status === 200)).toBe(true);
  });

  test("a subscription is refused instead of holding the connection open", async () => {
    const client = await connect(server.url, "auto");
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    const outcome = await client.listen({ toolsListChanged: true }).then(() => "opened", () => "refused");
    expect(outcome).toBe("refused");
  });
});

describe("when something breaks", () => {
  test("a database error is generic to Claude and to the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = await connect(server.url);
    await seed({ caption: "private words" });
    await db().query("ALTER TABLE items RENAME COLUMN caption TO moved");
    try {
      const { isError, text } = await call(client, "reels_list");
      expect(isError).toBe(true);
      expect(text).toBe("The saved reels could not be read. Trying again may not help, so tell the user the bot needs fixing.");
      expect(log.mock.calls).toEqual([["mcp_read_failed", "42703"]]);
    } finally {
      await db().query("ALTER TABLE items RENAME COLUMN moved TO caption");
      log.mockRestore();
    }
  });

  test("broken settings are an empty 500", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const good = config().MCP_KEY_SHA256;
    Object.defineProperty(config(), "MCP_KEY_SHA256", { configurable: true, get() { throw new Error("secret detail"); } });
    try {
      const reply = await raw(server.url, { headers: { ...JSON_HEADERS, ...AUTH }, body: LIST_TOOLS });
      expect(reply).toMatchObject({ status: 500, body: "" });
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret detail");
    } finally {
      Object.defineProperty(config(), "MCP_KEY_SHA256", { configurable: true, writable: true, value: good });
      log.mockRestore();
    }
  });
});
