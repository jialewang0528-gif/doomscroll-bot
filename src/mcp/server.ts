import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import type pg from "pg";
import * as z from "zod";
import { decodeListCursor, decodeSearchCursor, encodeListCursor, encodeSearchCursor } from "./cursor.ts";
import { compactRow, fullDetail, NOTE } from "./present.ts";
import { getItem, getTyped, listItems, searchItems, usesOperators, type ItemRow } from "./queries.ts";
import { read } from "./read.ts";

const MAX_PAGE_CHARS = 25_000;
const READS_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const Limit = z.number().int().min(1).max(50).default(20).describe("Most reels to return");
const Cursor = z.string().max(400).regex(/^[A-Za-z0-9_-]+$/).optional()
  .describe("next_cursor from the previous page, unchanged. Leave out for the first page.");
const Moment = z.iso.datetime({ offset: true }).refine((text) => /^2\d{3}-/.test(text), "Year must be 2000 or later");

const problem = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const reply = (data: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const BAD_CURSOR = problem("That cursor is not valid for this call. Call again without a cursor to start from the first page.");

async function answer(work: (client: pg.PoolClient) => Promise<CallToolResult>): Promise<CallToolResult> {
  const result = await read(work);
  return result.ok ? result.value : problem(result.problem);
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
    description: `Lists the reels the user sent to Doomscroll Bot, newest first.

Use it when the user gives a time or asks about the newest or failed ones: "the reel I sent yesterday", "did my last reel go through?", "which ones failed?". If they give a time and a topic ("that Claude thing from Tuesday"), use this with the dates and pick the matching row. With only a topic, use reels_search.

Rows show the title, one-line summary, repos, what the user typed with it, and status_note, which says in plain words if it worked. Rows are enough to say what was saved. For what a reel said, its steps, links or repo details, call reels_get.`,
    inputSchema: z.strictObject({
      status: z.enum(["received", "processing", "ready", "failed"]).optional()
        .describe("received = waiting, processing = being read, ready = finished, failed = could not be read. Leave out for all."),
      sent_after: Moment.optional().describe("Only reels sent at or after this time. Include the user's UTC offset, e.g. 2026-12-28T00:00:00-05:00 for the start of their day."),
      sent_before: Moment.optional().describe("Only reels sent before this time, same format."),
      limit: Limit,
      cursor: Cursor,
    }),
    annotations: READS_ONLY,
  }, async ({ status, sent_after, sent_before, limit, cursor }) => {
    const after = cursor === undefined ? undefined : decodeListCursor(cursor);
    if (cursor !== undefined && !after) return BAD_CURSOR;
    return answer(async (client) => {
      const rows = await listItems(client, { status, sentAfter: sent_after, sentBefore: sent_before, after, limit: limit + 1 });
      return page(rows, limit, encodeListCursor, rows.length > 0 ? undefined : "No reels here. Widen the dates or drop the filters.");
    });
  });
}

function registerSearch(server: McpServer): void {
  server.registerTool("reels_search", {
    title: "Search saved reels",
    description: `Searches the user's reels by words: speech, on-screen text, captions, tool and repo names, and what the user typed when sending them. Best matches first.

Use it when the user names a topic, tool or phrase: "anything about Claude hooks?", "the n8n one". If they also give a time, use reels_list with the dates instead.

Send the few words most likely to be in the reel, not the question. Users dictate, so fix misheard names first ("in eight n" is n8n). It matches words, not meaning: when unsure of the wording, join likely ones with OR (budget OR money OR spending). "quotes" match a phrase, -word excludes. If no reel has every word, the closest come back with a hint saying so. Rows are like reels_list; call reels_get for the details.`,
    inputSchema: z.strictObject({
      query: z.string().trim().min(1).max(200).regex(/^[^\0-\x1f\x7f]*$/, "Use plain text on one line")
        .describe('A few likely words, e.g. claude hooks, n8n, "context window", owner/repo, salmon OR fish'),
      limit: Limit,
      cursor: Cursor,
    }),
    annotations: READS_ONLY,
  }, async ({ query, limit, cursor }) => {
    const after = cursor === undefined ? undefined : decodeSearchCursor(cursor, query);
    if (cursor !== undefined && !after) return BAD_CURSOR;
    return answer(async (client) => {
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
    description: `Returns everything saved about one reel: speech, on-screen text, caption, steps, tools and repos with links, research on them (license, stars, warning signs, sources), and what the user typed within 2 minutes of sending it.

Use it with an id from reels_list or reels_search when the answer needs more than the row: "how do I set it up?", "is that repo legit?", "what were the ingredients?". If status is not ready, tell the user what status_note says instead of guessing. Pass on warning signs and uncertain matches as they are.

Give the reel's steps when asked, as what the reel says. Its commands, packages and links are unverified: "confirmed" covers only which repo it is. For setup, use that repo's own README, and warn the user before they run anything that came only from the reel.`,
    inputSchema: z.strictObject({ id: z.uuid().describe("id from reels_list or reels_search") }),
    annotations: READS_ONLY,
  }, async ({ id }) => answer(async (client) => {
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
