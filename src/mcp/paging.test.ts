import * as fc from "fast-check";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { db } from "../db.ts";
import { callJson, connect, seed, startServer, type Page } from "./harness.fixture.ts";

let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;
beforeAll(async () => { server = await startServer(); client = await connect(server.url); });
afterAll(() => server.close());

// Few different times and scores, so ties are the normal case.
const time = fc.constantFrom("2026-12-28T20:00:00Z", "2026-12-28T20:00:00.000001Z", "2026-12-28T20:00:00.000002Z", "2026-12-28T20:00:00.001Z", "2026-12-29T00:00:00Z");
const words = fc.constantFrom("zebra", "zebra zebra", "zebra lion", "a long line about one zebra and other things");
const reel = fc.record({ id: fc.uuid({ version: 4 }), sentAt: time, speech: words });
const step = fc.oneof(fc.record({ add: reel }), fc.record({ remove: fc.nat() }));

type Reel = { id: string; sentAt: string; speech: string };
const add = ({ id, sentAt, speech }: Reel) => seed({ id, sentAt, analysis: { speech } });

test.each<[string, Record<string, unknown>]>([
  ["reels_list", {}], ["reels_search", { query: "zebra" }], ["reels_search", { query: "zebra unicorn" }],
])("%s %o: whatever stays is seen exactly once, while reels come and go", async (name, args) => {
  const reels = fc.uniqueArray(reel, { selector: ({ id }) => id, minLength: 1, maxLength: 25 });
  await fc.assert(fc.asyncProperty(reels, fc.array(fc.array(step, { maxLength: 4 }), { maxLength: 12 }), fc.integer({ min: 1, max: 6 }), async (start, rounds, limit) => {
    await db().query("TRUNCATE items CASCADE");
    await Promise.all(start.map(add));
    const stays = new Set(start.map(({ id }) => id));
    const change = async (round: (typeof rounds)[number]) => Promise.all(round.map(async (one) => {
      if ("add" in one) return add({ ...one.add, id: randomUUID() });
      const id = start[one.remove % start.length]!.id;
      stays.delete(id);
      return db().query("DELETE FROM items WHERE id = $1", [id]);
    }));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      // The changes run at the same time as the page is read.
      const [result]: [Page, unknown] = await Promise.all([
        callJson<Page>(client, name, { ...args, limit, ...(cursor === null ? {} : { cursor }) }), change(rounds[page] ?? [])]);
      seen.push(...result.reels.map(({ id }) => id));
      cursor = result.next_cursor;
      if (cursor === null) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect([...stays].filter((id) => !seen.includes(id))).toEqual([]);
  }), { numRuns: 120 });
}, 60_000);
