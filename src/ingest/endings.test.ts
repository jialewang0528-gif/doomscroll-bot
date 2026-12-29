import { beforeEach, expect, test, vi } from "vitest";
import { finish } from "../../workflows/stages.ts";
import { db } from "../db.ts";
import { saveToken } from "../instagram/token.ts";
import { finishEndings, restartStuck } from "./daily.ts";
import { dm, reel, T0 } from "./payloads.fixture.ts";
import { deliver, fakeRunner, items, reset } from "./testkit.fixture.ts";

// The real ending and the real sendReply. Only Meta is replaced.
const told: string[] = [];
let metaAnswers = 200;
const errors = vi.spyOn(console, "error").mockImplementation(() => {});
const READING = { title: "Budget app", summary: "s", speech: "", onScreenText: "", steps: [], mentions: [] };

beforeEach(async () => {
  await reset();
  await saveToken("test-instagram-token", null);
  told.length = 0;
  metaAnswers = 200;
  errors.mockClear();
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    if (metaAnswers === 200) told.push(JSON.parse(String(init?.body)).message.text);
    return new Response("{}", { status: metaAnswers });
  });
});

/** An item whose run died: `columns` says how far it got. */
async function died(mid: string, columns: Record<string, unknown>, title: string | null = "A caption") {
  await deliver(fakeRunner().start, dm(mid, { attachments: [reel(mid.slice(1), title as string)] }, { at: T0 + Number(mid.slice(1)) }));
  const all = { status: "processing", attempt: 3, updated_at: new Date(Date.now() - 7 * 3_600_000), ...columns };
  const names = Object.keys(all);
  await db().query(`UPDATE items SET ${names.map((name, n) => `${name} = $${n + 2}`).join(", ")} WHERE mid = $1`, [mid, ...Object.values(all)]);
}
const daily = async () => { await restartStuck(); await finishEndings(finish); };
const state = async () => Object.fromEntries((await items()).map((item) => [item.mid, `${item.status}${item.partial ? " partial" : ""} ${item.attempt}`]));

test("a third dead attempt ends with whatever was saved: a full reading, a caption, or nothing", async () => {
  await died("m1", { analysis: READING });
  await died("m2", {});
  await died("m3", {}, "");
  await died("m4", { attempt: 2 });
  await daily();
  await daily();
  expect(await state()).toEqual({ m1: "ready 3", m2: "ready partial 3", m3: "failed 3", m4: "received 3" });
  expect(told).toHaveLength(3);
  for (const answer of [/^Saved: Budget app$/, /^Saved, but only from its caption: A caption/, /^Something broke on my side/]) {
    expect(told).toContainEqual(expect.stringMatching(answer));
  }
});

test("someone who was answered before the run died is not told again, however many attempts die after it", async () => {
  await died("m1", { analysis: READING, partial: true, attempt: 1 });
  const { id } = (await items())[0];
  await db().query("INSERT INTO replies (reply_key, outcome) VALUES ($1, 'sent')", [`item:${id}:1`]);
  for (let day = 0; day < 4; day++) {
    await daily();
    await db().query("UPDATE items SET status = 'processing', updated_at = now() - interval '7 hours' WHERE status = 'received'");
  }
  expect(await state()).toEqual({ m1: "ready partial 3" });
  expect(told).toEqual([]);
  const again = vi.fn(finish);
  await finishEndings(again);
  expect(again).not.toHaveBeenCalled();
});

test("a new round is answered again, even though the round before was", async () => {
  await died("m1", { round: 2 });
  await db().query("INSERT INTO replies (reply_key, outcome) VALUES ($1, 'sent')", [`item:${(await items())[0].id}:1`]);
  await daily();
  expect(told).toHaveLength(1);
});

test("an ending whose reply a crash swallowed is told late, once, and with the reason that was stored", async () => {
  await died("m1", { status: "failed", error_code: "too_large", updated_at: new Date(Date.now() - 25 * 3_600_000) }, "");
  await died("m2", { status: "ready", analysis: READING, updated_at: new Date(Date.now() - 27 * 3_600_000) });
  await daily();
  await daily();
  expect(told, "m2 is too old to bring up").toEqual([expect.stringMatching(/over 100 MB/)]);
});

test("when Meta is too busy the job says so, tries the others, and the next one tells him", async () => {
  await died("m1", {});
  await died("m2", {});
  metaAnswers = 429;
  await expect(finishEndings(finish)).rejects.toThrow("finish_endings_incomplete");
  expect(errors.mock.calls).toEqual([["finish_failed", expect.any(String), "meta_http_429"], ["finish_failed", expect.any(String), "meta_http_429"]]);
  metaAnswers = 200;
  await finishEndings(finish);
  expect(told).toHaveLength(2);
});
