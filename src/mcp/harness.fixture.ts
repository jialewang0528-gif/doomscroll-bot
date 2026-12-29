import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";
import * as route from "../../app/api/mcp/route.ts";
import { config } from "../config.ts";
import { db } from "../db.ts";
import type { Analysis, Research } from "../types.ts";

// A busy machine should make these tests slow, not red.
vi.setConfig({ testTimeout: 30_000 });

export const KEY = randomBytes(32).toString("base64url");
config().MCP_KEY_SHA256 = createHash("sha256").update(KEY).digest("hex");

/** Serves the real route over real HTTP, passing raw headers on so duplicates survive. */
export async function startServer(): Promise<{ url: string; port: number; close: () => void }> {
  const server = createServer(async (req, res) => {
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method!, headers, ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
    });
    const response = await route[req.method as "POST"](request);
    res.writeHead(response.status, [...response.headers].flat());
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/api/mcp`, port, close: () => { server.closeAllConnections(); server.close(); } };
}

export type RawReply = { status: number; headers: IncomingHttpHeaders; body: string };

/** node:http instead of fetch, so odd and repeated headers can be sent. */
export function raw(url: string, init: { method?: string; headers?: OutgoingHttpHeaders; body?: string } = {}): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: init.method ?? "POST", headers: init.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => (body += chunk)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

export const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
export const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

export async function connect(url: string, mode: "legacy" | "auto" = "legacy"): Promise<Client> {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${KEY}` } } }));
  return client;
}

export type Row = {
  id: string; status: string; partial: boolean; status_note: string; sent_at: string;
  untrusted_reel_content: { title: string | null; summary: string | null; caption_start?: string | null; repos: string[] };
};
export type Page = { note: string; reels: Row[]; next_cursor: string | null; hint?: string };
export type Detail = Row & {
  note: string;
  truncated: boolean;
  messages_user_typed_within_2_minutes: { text: string }[];
  untrusted_reel_content: {
    title: string | null; summary: string | null; speech: string | null; on_screen_text: string | null; caption: string | null;
    steps: string[]; mentions: { name: string }[]; instagram_url: string | null; research: { findings: Research["findings"]; how_to_use: string | null } | null;
  };
};

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const [block] = result.content;
  if (result.content.length !== 1 || block?.type !== "text") throw new Error("Expected one text block");
  return { isError: result.isError === true, text: block.text };
}

export async function callJson<T>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { isError, text } = await call(client, name, args);
  if (isError) throw new Error(text);
  return JSON.parse(text) as T;
}

export type Seed = Partial<{
  id: string; mid: string; kind: string; status: string; partial: boolean; errorCode: string; caption: string; sourceUrl: string;
  sentAt: string; analysis: Partial<Analysis> | null; research: Research | null; searchText: string; blobPath: string;
}>;

/** search_text gets the parts the workflow puts there: no steps and no messages. */
export async function seed(item: Seed = {}): Promise<string> {
  const analysis = item.analysis === null ? null
    : { title: "A reel", summary: "About something.", speech: "", onScreenText: "", steps: [], mentions: [], ...item.analysis };
  const names = [...(analysis?.mentions.flatMap(({ name, urlSeen }) => [name, urlSeen]) ?? []),
    ...(item.research?.findings.flatMap(({ repos }) => repos.map(({ fullName }) => fullName)) ?? [])];
  const searchText = item.searchText ?? (analysis
    ? [analysis.title, analysis.summary, ...names, item.caption, analysis.onScreenText, analysis.speech].join("\n") : "");
  const { rows } = await db().query<{ id: string }>(
    `INSERT INTO items (id, mid, attachment_index, content_key, kind, source_url, caption, sent_at, status, partial, blob_path, analysis, research, error_code, search_text)
     VALUES ($1, $2, 0, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [item.id ?? randomUUID(), item.mid ?? randomUUID(), randomUUID(), item.kind ?? "ig_reel", item.sourceUrl ?? null, item.caption ?? null,
      item.sentAt ?? "2026-12-28T20:00:00Z", item.status ?? "ready", item.partial ?? false, item.blobPath ?? null,
      analysis && JSON.stringify(analysis), item.research ? JSON.stringify(item.research) : null, item.errorCode ?? null, searchText],
  );
  return rows[0]!.id;
}

export const typed = (text: string, sentAt: string) =>
  db().query("INSERT INTO messages (mid, text, sent_at) VALUES ($1, $2, $3)", [randomUUID(), text, sentAt]);

export const repo = (fullName: string, extra: Partial<Research["findings"][number]["repos"][number]> = {}) => ({
  fullName, url: `https://github.com/${fullName}`, description: null, stars: 10, forks: 1, createdAt: "2026-01-01T00:00:00Z",
  pushedAt: "2026-12-01T00:00:00Z", license: "MIT", archived: false, isFork: false, ownerCreatedAt: null, signals: [], ...extra,
});

export const finding = (mention: string, match: Research["findings"][number]["match"], repos: ReturnType<typeof repo>[] = []) =>
  ({ mention, match, repos, webSummary: null, sources: [] });
