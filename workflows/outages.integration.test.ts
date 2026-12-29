import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../src/db.ts";
import { addItem, createWorld, down, isGemini, readItem, resetDatabase, run, VIDEO_URL, type World } from "./world.fixture.ts";

let world: World;
beforeEach(async () => {
  await resetDatabase();
  world = createWorld();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { world.restore(); vi.restoreAllMocks(); });

test("an hour of outage only delays the result, and the item never looks dead meanwhile", async () => {
  let failures = 0;
  world.override = (url) => (isGemini(url) && failures++ < 8 ? down() : null);
  const id = await addItem();
  const ages: number[] = [];
  world.onEffect = async ({ url, when }) => {
    if (when !== "before" || !url || !isGemini(url)) return;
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
  expect(await readItem(noVideo)).toMatchObject({ status: "failed", error_code: "video_unavailable" });
  expect(await readItem(noReader)).toMatchObject({ status: "failed", error_code: "reader_failed" });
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

test("a caption is tried five times", async () => {
  world.override = (url) => (isGemini(url) ? down() : null);
  await run(await addItem({ sourceUrl: null }));
  expect(world.asks).toHaveLength(5);
});
