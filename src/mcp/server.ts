import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import type pg from "pg";
import * as z from "zod";
import { inTransaction } from "../db.ts";
import { decodeListCursor, decodeSearchCursor, encodeListCursor, encodeSearchCursor } from "./cursor.ts";
import { compactRow, fullDetail, NOTE } from "./present.ts";
import { getItem, getTyped, listItems, READ_ONLY, searchItems, usesOperators, type ItemRow } from "./queries.ts";

const MAX_PAGE_CHARS = 25_000;
const READS_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const Limit = z.number().int().min(1).max(50).default(20).describe("Most reels to return");
const Cursor = z.string().max(400).regex(/^[A-Za-z0-9_-]+$/).optional()
  .describe("next_cursor from the previous page, unchanged. Leave out for the first page.");
const Moment = z.iso.datetime({ offset: true }).refine((text) => /^2\d{3}-/.test(text), "Year must be 2000 or later");

const problem = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const reply = (data: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const BAD_CURSOR = problem("That cursor is not valid for this call. Call again without a cursor to start from the first page.");

/** Only the SQLSTATE is logged. Postgres messages can quote saved text. */
async function read(work: (client: pg.PoolClient) => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await inTransaction(async (client) => {
      await client.query(READ_ONLY);
      return work(client);
    });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
    console.error("mcp_read_failed", code);
    return problem("The saved reels could not be read right now. Try again in a minute.");
  }
}

/** Asks for one row more than the page, and drops rows from the end until the page fits. */
function page<Row extends ItemRow>(rows: Row[], limit: number, cursorFor: (row: Row) => string, hint?: string): CallToolResult {
  for (let count = Math.min(rows.length, limit); ; count--) {
    const last = rows[count - 1];
    const data = {
      note: NOTE,
      reels: rows.slice(0, count).map(compactRow),
      next_cursor: last && rows.length > count ? cursorFor(last) : null,
      ...(hint ? { hint } : {}),
    };
    if (count <= 1 || JSON.stringify(data).length <= MAX_PAGE_CHARS) return reply(data);
  }
}

function registerList(server: McpServer): void {
  server.registerTool("reels_list", {
    title: "List saved reels",
    description: `Lists the Instagram reels the user sent to Doomscroll Bot, newest first. Read-only.

Use it when the user points at a reel by time or asks what is there: "the reel I sent yesterday", "my last few reels", "did my reel go through?", "which ones failed?". For a topic or a name, use reels_search.

Each row has an id, sent time (UTC), status, a plain status_note, title, one-line summary and repo names. Reels that failed or are still being read are listed too. Call reels_get with an id before answering anything about what a reel said.`,
    inputSchema: z.strictObject({
      status: z.enum(["received", "processing", "ready", "failed"]).optional()
        .describe("received = waiting, processing = being read, ready = finished, failed = could not be read. Leave out for all."),
      sent_after: Moment.optional().describe("Only reels sent at or after this time. Include the user's UTC offset, e.g. 2026-12-28T00:00:00-05:00 for the start of their day."),
      sent_before: Moment.optional().describe("Only reels sent before this time, same format."),
      limit: Limit,
      cursor: Cursor,
    }),
    annotations: { title: "List saved reels", ...READS_ONLY },
  }, async ({ status, sent_after, sent_before, limit, cursor }) => {
    const after = cursor === undefined ? undefined : decodeListCursor(cursor);
    if (cursor !== undefined && !after) return BAD_CURSOR;
    return read(async (client) => {
      const rows = await listItems(client, { status, sentAfter: sent_after, sentBefore: sent_before, after, limit: limit + 1 });
      return page(rows, limit, encodeListCursor, rows.length > 0 ? undefined : "No reels here. Widen the dates or drop the filters.");
    });
  });
}

function registerSearch(server: McpServer): void {
  server.registerTool("reels_search", {
    title: "Search saved reels",
    description: `Searches everything saved from the user's reels: speech, on-screen text, captions, tool and repo names, and the messages the user typed when sending them. Best matches first. Read-only.

Use it when the user names a topic, tool or phrase: "what have I saved about Claude hooks?", "the n8n reel", "that owner/repo one". When they only give a time, use reels_list.

Every word must match, so send 1 to 3 distinctive words ("claude hooks"), not the whole question. "quotes" match a phrase, OR gives alternatives, -word excludes. If nothing comes back, try fewer or different words before saying it is not there. Rows look like reels_list; call reels_get with an id for the details.`,
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(200).regex(/^[^\0-\x1f\x7f]*$/, "Use plain text on one line")
        .describe('1 to 3 distinctive words, e.g. claude hooks, n8n, "context window", owner/repo'),
      limit: Limit,
      cursor: Cursor,
    }),
    annotations: { title: "Search saved reels", ...READS_ONLY },
  }, async ({ query, limit, cursor }) => {
    const after = cursor === undefined ? undefined : decodeSearchCursor(cursor, query);
    if (cursor !== undefined && !after) return BAD_CURSOR;
    return read(async (client) => {
      const search = (anyWord: boolean) => searchItems(client, { query, anyWord, after, limit: limit + 1 });
      let anyWord = after?.anyWord ?? false;
      let rows = await search(anyWord);
      if (rows.length === 0 && !after && !usesOperators(query)) {
        anyWord = true;
        rows = await search(anyWord);
      }
      const hint = rows.length === 0 ? "Nothing matches. Try other words, or reels_list to look by time."
        : anyWord ? "No reel has every word. These have some of them, closest first." : undefined;
      return page(rows, limit, (row) => encodeSearchCursor({ ...row, anyWord }, query), hint);
    });
  });
}

function registerGet(server: McpServer): void {
  server.registerTool("reels_get", {
    title: "Get one reel",
    description: `Returns everything saved about one reel: speech, on-screen text, caption, steps, tools and repos mentioned, research on them (GitHub facts, warning signals, sources), and what the user typed within 2 minutes of sending it. Read-only.

Use it after reels_list or reels_search, whenever the answer needs more than a title: "what was that repo?", "what were the steps?", "is it any good?". If status is not ready, tell the user what status_note says instead of guessing. Report research signals and uncertain matches as they are.`,
    inputSchema: z.strictObject({ id: z.uuid().describe("id from reels_list or reels_search") }),
    annotations: { title: "Get one reel", ...READS_ONLY },
  }, async ({ id }) => read(async (client) => {
    const item = await getItem(client, id);
    if (!item) return problem("No reel has that id. It may have been unsent. Use reels_list or reels_search to find the right one.");
    return reply(fullDetail(item, await getTyped(client, id)));
  }));
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "doomscroll-bot", version: "0.1.0" }, {
    instructions: `Doomscroll Bot holds Instagram reels the user sent it, already transcribed and researched. Find one with reels_list (by time) or reels_search (by topic), then read it with reels_get. ${NOTE}`,
  });
  registerList(server);
  registerSearch(server);
  registerGet(server);
  return server;
}
