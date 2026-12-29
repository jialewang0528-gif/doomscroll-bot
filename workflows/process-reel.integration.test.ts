import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getHookByToken } from "workflow/api";
import { db } from "../src/db.ts";
import { restartStuck, startWaiting } from "../src/ingest/daily.ts";
import { videoPath } from "../src/media/store.ts";
import { startProcessing } from "../src/start.ts";
import { addItem, countEffects, createWorld, decidesReply, down, finish, geminiAnswer, isGemini, OWNER_ID, READING, readItem, resetDatabase, run, startOver, VIDEO_URL, type World } from "./world.fixture.ts";

let world: World;
let logs: string[];
beforeEach(async () => {
  await resetDatabase();
  world = createWorld();
  logs = [];
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(JSON.stringify(args)); });
});
afterEach(() => { world.restore(); vi.restoreAllMocks(); });

describe("a normal reel", () => {
  test("is read, researched, saved and answered, and its video is deleted", async () => {
    const id = await addItem();
    await run(id);
    const item = await readItem(id);
    expect(item).toMatchObject({ status: "ready", partial: false, blob_path: null, error_code: null, analysis: { speech: READING.speech } });
    expect(item!.research).toMatchObject({ howToUse: "Follow its README.", findings: [{ mention: "acme/tool", match: "confirmed" }, { mention: "Cursor", match: "likely" }] });
    for (const part of [READING.speech, READING.summary, "My caption", "github.com/acme/tool", "Cursor"]) expect(item!.search_text).toContain(part);
    expect(world.messages).toEqual([{ to: OWNER_ID, text: "Saved: Try acme/tool" }]);
    expect(world.blobs.size).toBe(0);
  });

  test("starting it many times at once, and again later, gives one run and one reply", async () => {
    const id = await addItem();
    await Promise.all(Array.from({ length: 8 }, () => startProcessing(id, 1)));
    await finish(id);
    const { runId } = await getHookByToken(`reel:${id}:1`);
    await startProcessing(id, 1);
    // The finished run still holds the token, so no second one was even created.
    expect((await getHookByToken(`reel:${id}:1`)).runId).toBe(runId);
    expect(world.requests.filter((url) => url.href === VIDEO_URL)).toHaveLength(1);
    expect(world.messages).toHaveLength(1);
  });

  test("logs hold no URL, text or key", async () => {
    world.override = (url) => (isGemini(url) ? new Response("private answer") : url.href === VIDEO_URL ? new Response("", { status: 404 }) : null);
    await run(await addItem({ caption: "private caption" }));
    const all = logs.join("\n");
    expect(all).toContain("stage_failed");
    expect(all).not.toMatch(/https?:|asset_id|private|test-gemini-key-value|test-instagram-token-value|vercel_blob_rw/);
  });
});

describe("what he hears, and when", () => {
  const speech = () => world.messages.map(({ text }) => text);

  test("the answer comes as soon as the reel is read, and research goes on without a second one", async () => {
    let seen: unknown;
    const id = await addItem();
    world.onEffect = async ({ url, when }) => {
      if (seen || when !== "before" || url?.hostname !== "api.github.com") return;
      seen = [speech(), await readItem(id)];
    };
    await run(id);
    expect(seen).toMatchObject([["Saved: Try acme/tool"], { status: "processing", analysis: { title: READING.title } }]);
    expect(speech()).toEqual(["Saved: Try acme/tool"]);
    expect(await readItem(id)).toMatchObject({ status: "ready" });
  });

  test("research that is refused or down never delays the answer", async () => {
    world.override = (url, body) => (body.includes("google_search") ? Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }) : url.hostname === "api.github.com" ? down() : null);
    let researchAt = 0;
    world.onEffect = async ({ url, when }) => { if (when === "before" && url?.hostname === "api.github.com") researchAt ||= speech().length; };
    const id = await addItem();
    await run(id);
    expect(researchAt).toBe(1);
    expect(world.asks.filter((ask) => ask.includes("google_search"))).toHaveLength(1);
    expect((await readItem(id))!.research!.findings.map(({ webSummary }) => webSummary)).toEqual([expect.stringContaining("did not work"), expect.stringContaining("refused")]);
  });

  /** Reading takes this long, and he is told that it is slow after a tenth of a second. */
  function readSlowly(milliseconds: number) {
    process.env.SLOW_NOTICE_MS = "100";
    world.onEffect = async ({ url, body, when }) => { if (when === "before" && url && isGemini(url) && body.includes('"type":"video"')) await new Promise((resolve) => setTimeout(resolve, milliseconds)); };
  }
  const SLOW = "Got it. Reading is slow right now, I'll message you when it's done.";

  test("a slow reading is announced once, before the answer", async () => {
    readSlowly(2500);
    await run(await addItem());
    expect(speech()).toEqual([SLOW, "Saved: Try acme/tool"]);
  });

  test("a notice that Meta takes its time with still comes before the answer", async () => {
    process.env.SLOW_NOTICE_MS = "100";
    world.onEffect = async ({ url, body, when }) => {
      if (when !== "before" || !url) return;
      const seconds = body.includes("Got it.") ? 1.5 : isGemini(url) && body.includes('"type":"video"') ? 0.6 : 0;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    };
    await run(await addItem());
    expect(speech()).toEqual([SLOW, "Saved: Try acme/tool"]);
  });

  test("Google being busy for a while is announced once, however often it is asked", async () => {
    let asked = 0;
    process.env.SLOW_NOTICE_MS = "100";
    process.env.STAGE_RETRY_DELAY_MS = "700";
    world.override = (url) => (isGemini(url) && asked++ < 4 ? Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }) : null);
    await run(await addItem());
    expect(speech()).toEqual([SLOW, "Saved: Try acme/tool"]);
  });

  test("an unsend during a slow reading stops the notice and the answer", async () => {
    readSlowly(2500);
    const id = await addItem();
    const running = run(id);
    await db().query("DELETE FROM items WHERE id = $1", [id]);
    await running;
    expect(speech()).toEqual([]);
  });

  test("a used-up day ends at once and says so", async () => {
    world.override = (url) => (isGemini(url) ? Response.json({ error: { code: "quota_exceeded" } }, { status: 429 }) : null);
    await run(await addItem());
    await run(await addItem({ caption: null }));
    expect(speech()).toEqual(["Saved, but only from its caption: My caption\nToday's reading limit is used up. Send it again tomorrow for the rest.", "I've used up today's reading limit. Send it again tomorrow."]);
    expect(world.asks).toHaveLength(3);
  });

  test("a pasted link is told to be shared instead", async () => {
    const id = await addItem({ sourceUrl: "https://www.instagram.com/reel/abc/", caption: null });
    await db().query("UPDATE items SET kind = 'link' WHERE id = $1", [id]);
    await run(id);
    expect(speech()).toEqual(["I can't read pasted links. Share the reel to me from inside Instagram instead."]);
  });

  test("one image of a post is not called fully read", async () => {
    world.override = (url) => (url.href === VIDEO_URL ? new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/jpeg" } }) : null);
    const [post, photo] = [await addItem(), await addItem()];
    await db().query("UPDATE items SET kind = CASE WHEN id = $1 THEN 'ig_post' ELSE 'image' END", [post]);
    await run(post);
    await run(photo);
    expect(await readItem(post)).toMatchObject({ status: "ready", partial: true, analysis: { speech: READING.speech, summary: expect.stringMatching(/^It shows a tool\. \(Only one image/) } });
    expect(await readItem(photo)).toMatchObject({ status: "ready", partial: false, analysis: { summary: READING.summary } });
    expect(speech()).toEqual(["Saved one image: Try acme/tool\nIf the post has more slides, send me screenshots of them.", "Saved: Try acme/tool"]);
  });

  test("a run that died after answering is finished without a second answer or notice", async () => {
    process.env.SLOW_NOTICE_MS = "0";
    const id = await addItem();
    await db().query("UPDATE items SET attempt = 2, analysis = $2 WHERE id = $1", [id, JSON.stringify(READING)]);
    await db().query("INSERT INTO replies (reply_key) VALUES ($1)", [`item:${id}:1`]);
    await run(id, 2);
    expect(await readItem(id)).toMatchObject({ status: "ready" });
    expect(speech()).toEqual([]);
  });

  test("a run that died between the reading and the answer still answers", async () => {
    const id = await addItem();
    await db().query("UPDATE items SET attempt = 2, analysis = $2 WHERE id = $1", [id, JSON.stringify(READING)]);
    await run(id, 2);
    expect(speech()).toEqual(["Saved: Try acme/tool"]);
  });

  test("a run that died after answering from the caption keeps that reading", async () => {
    const id = await addItem();
    await db().query("UPDATE items SET attempt = 2, partial = true, analysis = $2 WHERE id = $1", [id, JSON.stringify({ ...READING, title: "From the caption" })]);
    await db().query("INSERT INTO replies (reply_key) VALUES ($1)", [`item:${id}:1`]);
    await run(id, 2);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, analysis: { title: "From the caption" } });
    expect(speech()).toEqual([]);
  });

  test("a run that died after the notice does not send it again, but does answer", async () => {
    readSlowly(1500);
    const id = await addItem();
    await db().query("UPDATE items SET attempt = 2 WHERE id = $1", [id]);
    await db().query("INSERT INTO replies (reply_key) VALUES ($1)", [`slow:${id}:1`]);
    await run(id, 2);
    expect(speech()).toEqual(["Saved: Try acme/tool"]);
  });
});

describe("tries are counted by kind", () => {
  test.each([0, 1, 2, 3])("%i outages of Meta do not use up the tries of one odd answer", async (outage) => {
    let [meta, answers] = [0, 0];
    world.override = (url) => {
      if (url.href === VIDEO_URL && meta++ < outage) return down();
      return isGemini(url) && answers++ === 0 ? geminiAnswer("not json") : null;
    };
    const id = await addItem({ caption: null });
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "ready" });
  });

  test("a reading that cannot be saved is paid for three times at most", async () => {
    world.onEffect = async ({ when, body }) => { if (when === "before" && body.includes("SET analysis = $3")) throw new Error("connection refused"); };
    const id = await addItem();
    await run(id);
    expect(world.asks.filter((ask) => ask.includes('"type":"video"'))).toHaveLength(3);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: true });
  });

  test("a lookup that fails for a moment is made again", async () => {
    let refused = 0;
    world.override = (url) => (url.hostname === "api.github.com" && refused++ === 0 ? down() : null);
    const id = await addItem();
    await run(id);
    expect((await readItem(id))!.research!.findings.map(({ match }) => match)).toEqual(["confirmed", "likely"]);
  });

  test("a failed GitHub lookup does not repeat the paid searches", async () => {
    const tools = Array.from({ length: 7 }, (_, i) => ({ name: `Tool${i}`, kind: "tool", urlSeen: null }));
    world.override = (url, body) => {
      if (url.hostname === "api.github.com") return new Response("", { status: 403 });
      return isGemini(url) && body.includes('"type":"video"') ? geminiAnswer({ ...READING, mentions: tools }) : null;
    };
    await run(await addItem());
    expect(world.asks.filter((ask) => ask.includes("google_search"))).toHaveLength(7);
  });
});

test("a server frozen while giving an ending lets go of the item by itself", { timeout: 20_000 }, async () => {
  let frozenAt = 0;
  const id = await addItem();
  world.onEffect = async ({ when, body }) => {
    if (frozenAt || when !== "before" || !body.includes("SET status = 'ready'")) return;
    frozenAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 7000));
  };
  const running = run(id);
  await vi.waitUntil(() => frozenAt > 0, { timeout: 5000 });
  world.onEffect = null;
  await db().query("UPDATE items SET updated_at = now() WHERE id = $1", [id]);
  expect(Date.now() - frozenAt).toBeLessThan(6500);
  await running;
  expect(await readItem(id)).toMatchObject({ status: "ready" });
  expect(world.messages).toHaveLength(1);
});

describe("work already paid for", () => {
  test.each([
    ["a video was read", "analysis", {}],
    ["a caption was read", "analysis", { sourceUrl: null }],
    ["everything was looked up", "research", {}],
  ])("a crash right after %s does not do it again", async (_name, column, fields) => {
    const id = await addItem(fields);
    let crashed = false;
    world.onEffect = async ({ when, body }) => {
      if (crashed || when !== "after" || !body.includes(`SET ${column} = $3`)) return;
      crashed = true;
      throw new Error("crash");
    };
    await run(id);
    expect(crashed).toBe(true);
    // One reading, one web search, one explanation.
    expect(world.asks).toHaveLength(3);
  });
});

test("a copy that is still being saved is waited for, so cleaning up cannot miss it", async () => {
  world.onEffect = async ({ url, when }) => {
    if (when === "before" && url?.hostname === "vercel.com" && url.searchParams.has("pathname")) await new Promise((resolve) => setTimeout(resolve, 300));
  };
  await run(await addItem());
  expect(world.requests.some((url) => url.searchParams.has("pathname"))).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(world.blobs.size).toBe(0);
});

describe("an unsend or a newer attempt midway", () => {
  /** Runs `act` once, at each point of a run in turn. Points inside a transaction are moved to just after it. */
  async function atEveryPoint(act: (id: string) => Promise<unknown>, check: (id: string, where: string, replyDecided: boolean) => Promise<void>) {
    const total = await countEffects(world);
    for (let point = 0; point < total; point++) {
      startOver(world);
      const id = await addItem();
      let acted = false;
      let decided = false;
      world.onEffect = async (effect) => {
        if (!acted && effect.when === "after" && decidesReply(effect.body)) decided = true;
        if (acted || effect.index < point || effect.when !== "after" || effect.inTransaction) return;
        acted = true;
        const hook = world.onEffect;
        world.onEffect = null;
        await act(id);
        world.onEffect = hook;
      };
      await run(id);
      world.onEffect = null;
      if (acted) await check(id, `point ${point}`, decided);
    }
  }

  test("after an unsend nothing is written back, sent, or left in storage", { timeout: 240_000 }, async () => {
    await atEveryPoint(
      (id) => db().query("DELETE FROM items WHERE id = $1", [id]),
      async (id, where, replyDecided) => {
        expect(await readItem(id), where).toBeUndefined();
        expect(world.blobs.size, where).toBe(0);
        expect(world.messages.length, where).toBe(replyDecided ? 1 : 0);
      },
    );
  });

  test("an old run never changes a newer attempt, or its video", { timeout: 240_000 }, async () => {
    const snapshots = new Map<string, unknown>();
    await atEveryPoint(
      async (id) => {
        await db().query("UPDATE items SET attempt = 2, status = 'processing', blob_path = $2, analysis = NULL, research = NULL, search_text = '' WHERE id = $1", [id, videoPath(id, 2)]);
        world.blobs.set(videoPath(id, 2), Buffer.from("new"));
        snapshots.set(id, await readItem(id));
      },
      async (id, where) => {
        expect(await readItem(id), where).toEqual(snapshots.get(id));
        expect([...world.blobs.keys()], where).toEqual([videoPath(id, 2)]);
      },
    );
  });

  test("the daily job takes over from a silent run, which then changes and sends nothing", async () => {
    const id = await addItem();
    let takenOver = false;
    world.onEffect = async ({ url, when }) => {
      if (takenOver || when !== "before" || !url || !isGemini(url)) return;
      takenOver = true;
      await db().query("UPDATE items SET updated_at = now() - interval '7 hours' WHERE id = $1", [id]);
      await restartStuck();
      await startWaiting(startProcessing);
      await finish(id, 2);
    };
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "ready", attempt: 2, partial: false, blob_path: null });
    expect(world.messages).toHaveLength(1);
    expect((await db().query("SELECT reply_key FROM replies")).rows).toEqual([{ reply_key: `item:${id}:2` }]);
    expect(world.blobs.size).toBe(0);
  });

  test("an ending that the daily job gave is never changed", async () => {
    const id = await addItem();
    world.onEffect = async ({ url, when }) => {
      if (when === "before" && url && isGemini(url)) await db().query("UPDATE items SET status = 'failed', error_code = 'internal' WHERE id = $1", [id]);
    };
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "failed", error_code: "internal", analysis: null });
  });

  test("a new attempt reads the video if the last one only got the caption, and keeps a full reading", async () => {
    const readBefore = JSON.stringify({ ...READING, title: "From before" });
    for (const [partial, title] of [[true, READING.title], [false, "From before"]] as const) {
      const id = await addItem();
      await db().query("UPDATE items SET attempt = 2, status = 'received', partial = $2, analysis = $3, search_text = CASE WHEN $2 THEN 'an ending' ELSE '' END WHERE id = $1", [id, partial, readBefore]);
      await run(id, 2);
      expect(await readItem(id)).toMatchObject({ status: "ready", partial: false, analysis: { title } });
    }
  });

  test("a new attempt after a failure runs and replies once more", async () => {
    world.override = (url) => (url.href === VIDEO_URL ? new Response("", { status: 404 }) : null);
    const id = await addItem({ caption: null });
    await run(id);
    world.override = () => null;
    await db().query("UPDATE items SET attempt = 2, status = 'received', error_code = NULL WHERE id = $1", [id]);
    await run(id, 2);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: false });
    expect(world.messages.map(({ text }) => text)).toEqual([expect.stringMatching(/^Instagram wouldn't give me that one/), "Saved: Try acme/tool"]);
  });
});

describe("when only part of it can be read", () => {
  const linkOnly = "Instagram gave me just a link. Send a screen recording for the rest.";
  const gone = "Instagram wouldn't give me the video. Send a screen recording for the rest.";
  test.each([
    ["an instagram.com page", { sourceUrl: "https://www.instagram.com/reel/abc/" }, null, linkOnly],
    ["no URL", { sourceUrl: null }, null, linkOnly],
    ["an HTML answer", {}, () => new Response("<html>", { headers: { "content-type": "text/html" } }), linkOnly],
    ["a deleted video", {}, () => new Response("", { status: 410 }), gone],
  ])("%s gives a partial result from the caption, without scraping", async (_name, fields, video, reason) => {
    world.override = (url) => (video && url.href === VIDEO_URL ? video() : null);
    const id = await addItem(fields);
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: true, analysis: { speech: "", onScreenText: "" } });
    expect(world.messages).toEqual([{ to: OWNER_ID, text: `Saved, but only from its caption: Try acme/tool\n${reason}` }]);
    expect(world.requests.some((url) => url.hostname.endsWith("instagram.com"))).toBe(false);
  });

  test("an unreadable video falls back to the caption", async () => {
    world.override = (url, body) => (isGemini(url) && body.includes('"type":"video"') ? Response.json({ error: { code: "safety" } }, { status: 400 }) : null);
    const id = await addItem();
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "ready", partial: true });
  });

  test("the caption is kept even when the reader does not work at all", async () => {
    world.override = (url) => (isGemini(url) ? new Response("", { status: 401 }) : null);
    const id = await addItem({ caption: "First line github.com/acme/tool\nmore" });
    await run(id);
    const item = await readItem(id);
    expect(item).toMatchObject({ status: "ready", partial: true, analysis: { summary: "First line github.com/acme/tool\nmore" } });
    expect(item!.research!.findings[0]!.webSummary).toContain("Not checked");
    expect(world.messages[0]!.text).toBe("Saved, but only from its caption: First line\nI couldn't read the video. Send it again, or send a screen recording.");
  });

  test("garbage from the reader is tried three times, then given up", async () => {
    world.override = (url) => (isGemini(url) ? geminiAnswer("not json") : null);
    const id = await addItem({ caption: null });
    await run(id);
    expect(await readItem(id)).toMatchObject({ status: "failed", error_code: "reader_failed" });
    expect(world.asks).toHaveLength(3);
  });

  test("failed research never loses the reading, and says what is missing", async () => {
    world.override = (url, body) => (url.hostname === "api.github.com" || body.includes("google_search") ? down() : null);
    const id = await addItem();
    await run(id);
    const item = await readItem(id);
    expect(item).toMatchObject({ status: "ready", partial: false, analysis: { speech: READING.speech } });
    for (const found of item!.research!.findings) expect(found.webSummary).toContain("Not checked");
  });

  test("one failed lookup does not lose the others, and a missing explanation is stated", async () => {
    world.override = (_url, body) => (body.includes("google_search") ? new Response("nope") : body.includes('"howToUse"') ? down() : null);
    const id = await addItem();
    await run(id);
    const item = await readItem(id);
    expect(item!.research!.findings.map((found) => found.match)).toEqual(["confirmed", "uncertain"]);
    expect(item!.research!.howToUse).toContain("gap");
  });
});

describe("hostile reels", () => {
  test("huge text and NUL characters can be saved and searched", async () => {
    // Rare characters joined by hyphens make the largest index per character that we found.
    const rare = (i: number) => String.fromCodePoint(0x4e00 + (i % 20_900));
    const words = Array.from({ length: 40_000 }, (_, i) => `${rare(i)}-${rare(i * 3 + 5)}-${rare(i * 11 + 2)}`).join(" ");
    world.override = (url, body) => (isGemini(url) && body.includes('"type":"video"') ? geminiAnswer({ ...READING, speech: `nul\0inside zebra ${words}`, onScreenText: words, title: "half \ud83d" }) : null);
    const id = await addItem({ caption: words });
    await run(id);
    const item = await readItem(id);
    expect(item).toMatchObject({ status: "ready", partial: false });
    expect(item!.search_text).toHaveLength(100_000);
    // A huge caption must not push out what was said.
    expect((await db().query("SELECT 1 FROM items WHERE search @@ plainto_tsquery('english', 'zebra')")).rowCount).toBe(1);
  });
});
