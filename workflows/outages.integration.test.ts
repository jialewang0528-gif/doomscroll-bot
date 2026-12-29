import { LATER } from "./schedule.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../src/db.ts";
import { addItem, createWorld, down, isFirstModel, isGemini, readItem, resetDatabase, run, VIDEO_URL, type World } from "./world.fixture.ts";

let world: World;
beforeEach(async () => {
  await resetDatabase();
  world = createWorld();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { world.restore(); vi.restoreAllMocks(); });

test("an hour of outage only delays the result, and the item never looks dead meanwhile", async () => {
  let failures = 0;
  world.override = (url) => (isGemini(url) && failures++ < 24 ? down() : null);
  const id = await addItem();
  const ages: number[] = [];
  world.onEffect = async ({ url, when, body }) => {
    if (when !== "before" || !url || !isGemini(url) || !isFirstModel(body)) return;
    const hook = world.onEffect;
    world.onEffect = null;
    const { rows } = await db().query<{ age: number }>("SELECT extract(epoch FROM now() - updated_at)::float AS age FROM items WHERE id = $1", [id]);
    ages.push(rows[0]!.age);
    await db().query("UPDATE items SET updated_at = now() - interval '5 hours' WHERE id = $1 AND status = 'processing'", [id]);
    world.onEffect = hook;
  };
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: false });
  expect(world.messages).toHaveLength(1);
  // Each of the nine readings began by marking the item as alive.
  expect(ages.slice(0, 9).every((age) => age < 60)).toBe(true);
});

test("retries use our own copy, so Meta's address may stop working in between", async () => {
  let readings = 0;
  world.override = (url) => {
    if (isGemini(url) && readings++ === 0) return down();
    return url.href === VIDEO_URL && readings > 0 ? new Response("", { status: 403 }) : null;
  };
  const id = await addItem();
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: false });
});

test("a reel is read even if storage never works", async () => {
  let readings = 0;
  world.override = (url) => {
    if (isGemini(url) && readings++ === 0) return down();
    return url.hostname === "vercel.com" || url.hostname.includes("blob.") ? down() : null;
  };
  const id = await addItem();
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: false });
  expect(world.messages).toHaveLength(1);
});

test("whatever never works, the item fails with its own reason and one reply", async () => {
  const deadVideo = `${VIDEO_URL}&dead`;
  const noVideo = await addItem({ caption: null, sourceUrl: deadVideo });
  const noReader = await addItem({ caption: null });
  world.override = (url) => (url.href === deadVideo || isGemini(url) ? down() : null);
  await Promise.all([noVideo, noReader].map((id) => run(id)));
  expect(await readItem(noVideo)).toMatchObject({ status: "failed", error_code: "gone" });
  expect(await readItem(noReader)).toMatchObject({ status: "failed", error_code: "unreadable" });
  expect(world.messages).toHaveLength(2);
  for (const { text } of world.messages) expect(text).toMatch(/Send/);
  expect(world.blobs.size).toBe(0);
});

test("the ending waits for our own database, longer than any other step", async () => {
  const id = await addItem({ sourceUrl: null });
  let failures = 0;
  world.onEffect = async ({ when, body }) => {
    if (when === "before" && body.includes("FOR UPDATE") && failures++ < 13) throw new Error("connection refused");
  };
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready" });
  expect(world.messages).toHaveLength(1);
});

test("while Google is down he gets the caption as it is after two rounds, and it is read properly later", async () => {
  let askedBeforeReply = 0;
  world.override = (url) => {
    if (!isGemini(url)) return null;
    if (world.messages.length === 0) askedBeforeReply++;
    return world.asks.length <= 12 ? down() : null;
  };
  const id = await addItem({ sourceUrl: null, caption: "Raw words" });
  await run(id);
  expect(askedBeforeReply).toBe(6);
  expect(world.messages.map(({ text }) => text)).toEqual([expect.stringMatching(/^Saved, but only from its caption: Raw words\n/)]);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, error_code: "page", analysis: { title: "Try acme/tool", speech: "" } });
});

test("a caption that is never read properly is still kept, and the asking ends", async () => {
  world.override = (url) => (isGemini(url) ? down() : null);
  const id = await addItem({ sourceUrl: null, caption: "Raw words" });
  await run(id);
  expect(world.asks.filter(isFirstModel)).toHaveLength(2 + 1 + LATER.length);
  expect(world.messages).toHaveLength(1);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, analysis: { summary: "Raw words" } });
});

test("no wait for a proper reading is so long that the daily job takes the run for dead", () => {
  expect(Math.max(...LATER)).toBeLessThan(6 * 3600);
});
