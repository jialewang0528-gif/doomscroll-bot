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
  expect(said()).toEqual(["Saved, but without the video: Try acme/tool\nInstagram won't share its video, or it's too big. I read its cover and the rest."]);
});

test.each([["refuses", () => new Response(null, { status: 429 })], ["wants a login", () => new Response(null, { status: 302, headers: { location: "https://www.instagram.com/accounts/login/" } })], ["is down", down]])(
  "when Instagram %s, the caption is still saved and he hears back", async (_name, answer) => {
    world.override = (url) => (url.hostname === "www.instagram.com" ? answer() : null);
    const id = await addItem({ sourceUrl: link("REEL001") });
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, error_code: "page" });
    expect(said()).toEqual(["Saved, but only from its caption: Try acme/tool\nInstagram wouldn't show me that post. It may be private or deleted. Send it again later to retry."]);
    expect(pages().length).toBeLessThanOrEqual(3);
  });

test("the caption from the page is kept even if the reading fails", async () => {
  world.override = (url) => (isGemini(url) ? new Response("", { status: 401 }) : null);
  const id = await addItem({ sourceUrl: link("SLIDES1", "p"), caption: null });
  await run(id);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, analysis: { summary: "Three good tools for your next project" } });
});

const CAPTION = "Three good tools for your next project";
const keys = async () => (await db().query("SELECT content_key FROM items ORDER BY 1")).rows.map((row) => row.content_key);
const messagesOf = async (id: string) => (await db().query("SELECT mid FROM item_messages WHERE item_id = $1 ORDER BY 1", [id])).rows.map((row) => row.mid);
async function add(kind: "link" | "ig_post" | "ig_reel", mid: string, fields: Parameters<typeof addItem>[0]) {
  const id = await addItem(fields);
  await db().query("UPDATE items SET kind = $2 WHERE id = $1", [id, kind]);
  await db().query("INSERT INTO item_messages (mid, attachment_index, item_id, sent_at) VALUES ($2, 0, $1, now())", [id, mid]);
  return id;
}
/** A shared post: only its first picture comes. */
const shared = (mid: string, caption = "three good tools, for your next project!") => add("ig_post", mid, { sourceUrl: "https://scontent.cdninstagram.com/one.jpg", caption });
const pasted = (mid = "pasted") => add("link", mid, { sourceUrl: link("SLIDES1", "p"), caption: null });

test("he shares a post and pastes its link when asked: the whole post replaces the picture, and keeps both messages", async () => {
  const picture = await shared("shared");
  const other = await shared("other", "Another post with a caption of its own");
  await run(picture);
  await run(other);
  expect(said()[0]).toBe("Saved one image: Try acme/tool\nInstagram gave me just one picture. If there are more, tap Share, then Copy link, and paste it here. I'll read every slide.");
  const whole = await pasted();
  await run(whole);
  expect(await readItem(picture)).toBeUndefined();
  expect(await readItem(other)).toBeDefined();
  expect(await messagesOf(whole)).toEqual(expect.arrayContaining(["pasted", "shared"]));
  expect(said().at(-1)).toBe("Saved: Try acme/tool");
});

test("he pastes the link while the picture is still being read: one item, and only the answer about the whole post", async () => {
  const picture = await shared("shared");
  const whole = await pasted();
  world.onEffect = async ({ url, body, when }) => {
    // The picture is with the reader when the link comes in and is read to its end.
    if (when !== "before" || !url || !isGemini(url) || !body.includes('"type":"image"')) return;
    world.onEffect = null;
    await run(whole);
  };
  await run(picture);
  expect(await readItem(picture)).toBeUndefined();
  expect(await messagesOf(whole)).toEqual(expect.arrayContaining(["pasted", "shared"]));
  expect(said()).toEqual(["Saved: Try acme/tool"]);
});

test("the link first and the post afterwards, also twice: it joins the whole post without being read, and he is told", async () => {
  const whole = await pasted();
  await run(whole);
  const asked = world.asks.length;
  for (const mid of ["later", "again"]) await run(await shared(mid));
  expect(world.asks.filter((ask) => ask.includes('"type":"image"')).length).toBe(1);
  expect(world.asks).toHaveLength(asked);
  expect(await messagesOf(whole)).toEqual(expect.arrayContaining(["again", "later", "pasted"]));
  expect(said()).toEqual(["Saved: Try acme/tool", ...Array(2).fill("Already saved: Try acme/tool. Ask Claude about it.")]);
});

test("a creator's standard caption costs him nothing: a shared reel replaces no post, and neither does a link with two candidates", async () => {
  await run(await shared("shared"));
  await run(await add("ig_reel", "reel", { sourceUrl: link("REEL001"), caption: CAPTION }));
  expect(await keys()).toHaveLength(2);
  await run(await shared("second"));
  await run(await pasted());
  expect(await keys()).toHaveLength(4);
});

test("a post from last week with the same caption is left alone", async () => {
  const old = await shared("shared");
  await run(old);
  await db().query("UPDATE items SET sent_at = sent_at - interval '4 days' WHERE id = $1", [old]);
  await run(await pasted());
  expect(await readItem(old)).toBeDefined();
});

test("while Google is down the page is opened three times at most, and he has the caption", async () => {
  world.override = (url) => (isGemini(url) ? down() : null);
  const id = await addItem({ sourceUrl: link("REEL001") });
  await run(id);
  expect(pages()).toHaveLength(3);
  expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, error_code: "unreadable" });
  expect(said()).toEqual([expect.stringMatching(/^Saved, but only from its caption: My caption\n/)]);
});

test("a short caption is not proof that two posts are the same", async () => {
  await run(await shared("shared", "With music"));
  await run(await add("link", "pasted", { sourceUrl: link("MUSIC01"), caption: "With music" }));
  expect(await keys()).toHaveLength(2);
});
