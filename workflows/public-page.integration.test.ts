import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../src/db.ts";
import { addItem, createWorld, down, isFirstModel, isGemini, readItem, resetDatabase, run, type World } from "./world.fixture.ts";

// Settings are read once, when the first step runs, as on a real server.
vi.hoisted(() => { process.env.READ_PUBLIC_PAGES = "on"; });

let world: World;
beforeEach(async () => {
  await resetDatabase();
  world = createWorld();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { world.restore(); vi.restoreAllMocks(); });

const link = (code: string, kind = "reel") => `https://www.instagram.com/${kind}/${code}/`;
const pages = () => world.requests.filter((url) => url.hostname === "www.instagram.com").map((url) => url.pathname);
const said = () => world.messages.map(({ text }) => text);
const parts = () => (JSON.parse(world.asks.find(isFirstModel)!) as { input: { type: string; text?: string }[] }).input;

test("a shared reel is watched in full, with one look at its page", async () => {
  const id = await addItem({ sourceUrl: link("REEL001"), caption: "Its own caption" });
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: false, error_code: null, blob_path: null, analysis: { speech: "you need this tool" } });
  expect(said()).toEqual(["Saved: Try acme/tool"]);
  expect(pages()).toEqual(["/reel/REEL001/embed/captioned/"]);
  expect(parts().map(({ type }) => type)).toEqual(["video", "text"]);
  expect(world.blobs.size).toBe(0);
});

test("every slide of a post is read in one question, in order", async () => {
  const id = await addItem({ sourceUrl: link("SLIDES1", "p"), caption: null });
  await run(id);
  expect(parts().slice(0, 6).map(({ type, text }) => text ?? type)).toEqual(["Slide 1 of 3:", "image", "Slide 2 of 3:", "video", "Slide 3 of 3:", "image"]);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: false });
  expect((await db().query("SELECT caption FROM items")).rows).toEqual([{ caption: "Three good tools for your next project" }]);
});

test("a video that Instagram keeps to its app: the cover and caption are read, and he is told", async () => {
  const id = await addItem({ sourceUrl: link("MUSIC01"), caption: "With music" });
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, error_code: "cover" });
  expect(said()).toEqual(["Saved, but without the video: Try acme/tool\nInstagram doesn't let that video play outside its app, so I read its cover and caption."]);
});

test.each([["refuses", () => new Response(null, { status: 429 })], ["wants a login", () => new Response(null, { status: 302, headers: { location: "https://www.instagram.com/accounts/login/" } })], ["is down", down]])(
  "when Instagram %s, the caption is still saved and he hears back", async (_name, answer) => {
    world.override = (url) => (url.hostname === "www.instagram.com" ? answer() : null);
    const id = await addItem({ sourceUrl: link("REEL001") });
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, error_code: "page" });
    expect(said()).toEqual([expect.stringMatching(/^Saved, but only from its caption: /)]);
    expect(pages().length).toBeLessThanOrEqual(3);
  });

test("the caption from the page is kept even if the reading fails", async () => {
  world.override = (url) => (isGemini(url) ? new Response("", { status: 401 }) : null);
  const id = await addItem({ sourceUrl: link("SLIDES1", "p"), caption: null });
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, analysis: { summary: "Three good tools for your next project" } });
});

const keys = async () => (await db().query("SELECT content_key FROM items ORDER BY 1")).rows.map((row) => row.content_key);
async function firstPicture(caption: string, mid: string) {
  const id = await addItem({ caption });
  await db().query("UPDATE items SET kind = 'ig_post', status = 'ready', partial = true, error_code = 'one_image', analysis = '{\"title\":\"One\"}' WHERE id = $1", [id]);
  await db().query("INSERT INTO item_messages (mid, attachment_index, item_id, sent_at) VALUES ($2, 0, $1, now())", [id, mid]);
  return id;
}

test("the pasted link of a post replaces the single picture that came first, and takes its message along", async () => {
  const old = await firstPicture("three good tools, for your next project!", "shared");
  const other = await firstPicture("Another post with a caption of its own", "other");
  const id = await addItem({ sourceUrl: link("SLIDES1", "p"), caption: null });
  await run(id);
  expect(await readItem(old)).toBeUndefined();
  expect(await readItem(other)).toBeDefined();
  expect((await db().query("SELECT item_id FROM item_messages WHERE mid = 'shared'")).rows).toEqual([{ item_id: id }]);
});

test("a short caption is not proof that two posts are the same", async () => {
  await firstPicture("With music", "shared");
  await run(await addItem({ sourceUrl: link("MUSIC01"), caption: "With music" }));
  expect(await keys()).toHaveLength(2);
});
