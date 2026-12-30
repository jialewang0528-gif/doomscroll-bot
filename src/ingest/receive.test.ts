import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { config } from "../config.ts";
import { db } from "../db.ts";
import { DAILY_HOUR_UTC, limitReply } from "./chat.ts";
import { dm, OWNER, reel, STRANGER, T0 } from "./payloads.fixture.ts";
import * as stages from "../../workflows/stages.ts";
import { deliver, everyRow, fakeRunner, items, reset, slowInserts } from "./testkit.fixture.ts";

const CODE = "test-pairing-code-value";
const logs = (["log", "warn", "error", "info"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const shared = (mid: string, videoId = "1", at = T0) => dm(mid, { attachments: [reel(videoId)] }, { at });
const unsent = (mid: string) => dm(mid, { is_deleted: true });
const finish = (status: string) => db().query(
  `UPDATE items SET status = $1, error_code = CASE WHEN $1 = 'failed' THEN 'internal' END, analysis = '{"title":"Cool\\nrepo"}'`, [status]);

beforeEach(() => reset());

describe("pairing", () => {
  beforeEach(() => reset({ owner: null }));
  const owners = async () => (await everyRow()).owner!.map((row) => row.sender_id);

  test("pairing again after unpairing is confirmed again, and repeating the code is not a new pairing", async () => {
    const { start } = fakeRunner();
    const [first] = await deliver(start, dm("p1", { text: CODE }));
    expect(await deliver(start, dm("p2", { text: CODE }))).toMatchObject([{ key: first!.key }]);
    await db().query("DELETE FROM owner");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const [second] = await deliver(start, dm("p3", { text: CODE }));
    expect(second!.key).not.toBe(first!.key);
  });

  test("the exact code pairs its sender, once, and is stored nowhere", async () => {
    const { start } = fakeRunner();
    expect(await deliver(start, dm("p", { text: CODE }))).toMatchObject([{ key: expect.stringMatching(/^paired:\d+$/), to: OWNER }]);
    await deliver(start, dm("p2", { text: CODE }));
    expect(await owners()).toEqual([OWNER]);
    expect(JSON.stringify(await everyRow())).not.toContain(CODE);
  });

  test.each([CODE.toUpperCase(), `${CODE[0]!.toUpperCase()}${CODE.slice(1)}`, `code: ${CODE}`, `“${CODE}”.`, `here you go ${CODE} thanks`])(
    "a phone keyboard's version works too, and is not stored: %s", async (text) => {
      expect(await deliver(fakeRunner().start, dm("p", { text }))).toMatchObject([{ key: expect.stringMatching(/^paired:\d+$/) }]);
      expect(await owners()).toEqual([OWNER]);
      expect((await everyRow()).messages).toEqual([]);
    });

  test("anything but the whole code does nothing", async () => {
    const before = await everyRow();
    for (const text of [`${CODE}x`, `x${CODE}`, CODE.slice(0, -1), CODE.replace("-", " "), `${"a ".repeat(200)}${CODE}`]) {
      await deliver(fakeRunner().start, dm("p", { text }));
    }
    expect(await everyRow()).toEqual(before);
  });

  test("a reel sent before pairing stores nothing, and the log says why nothing happened", async () => {
    const before = await everyRow();
    logs[1]!.mockClear();
    await deliver(fakeRunner().start, shared("m1"));
    expect(logs[1]!.mock.calls).toEqual([["webhook_not_paired"]]);
    expect(await everyRow()).toEqual(before);
    await reset();
    await deliver(fakeRunner().start, dm("m1", { attachments: [reel("1")] }, { from: STRANGER }));
    expect(logs[1]!.mock.calls.at(-1)).toEqual(["webhook_not_from_owner"]);
  });

  test("when many people race with the code, one wins and only the winner hears back", async () => {
    const senders = Array.from({ length: 12 }, (_, n) => String(100 + n));
    const replies = (await Promise.all(senders.map((from) => deliver(fakeRunner().start, dm(`p${from}`, { text: CODE }, { from }))))).flat();
    const [winner] = await owners();
    expect(await owners()).toHaveLength(1);
    expect(replies.map((reply) => reply.to)).toEqual([winner]);
  });

  test("two people in one delivery: the first to send the code wins", async () => {
    await deliver(fakeRunner().start, dm("a", { text: CODE }, { from: "101" }), dm("b", { text: CODE }, { from: "102" }));
    expect(await owners()).toEqual(["101"]);
  });

  test("after pairing the code is dead for everyone else", async () => {
    await reset();
    const before = await everyRow();
    expect(await deliver(fakeRunner().start, dm("p", { text: CODE }, { from: STRANGER }))).toEqual([]);
    expect(await everyRow()).toEqual(before);
  });
});

test("a stranger changes no table and starts nothing", async () => {
  const { runs, start } = fakeRunner();
  await deliver(start, shared("mine"));
  const before = await everyRow();
  const from = { from: STRANGER };
  const replies = await deliver(start, dm("s1", { text: "hello" }, from), dm("s2", { attachments: [reel("2")], text: "x" }, from),
    dm("mine", { is_deleted: true }, from), dm("s3", { is_unsupported: true }, from), dm("s4", { attachments: [reel("1")] }, from));
  expect(replies).toEqual([]);
  expect(await everyRow()).toEqual(before);
  expect(runs).toHaveLength(1);
});

test("a reel with a typed note saves both and starts one run", async () => {
  const { runs, start } = fakeRunner();
  expect(await deliver(start, dm("m1", { text: "check this", attachments: [reel("1", "Caption")] }))).toEqual([]);
  const rows = await everyRow();
  expect(rows.messages).toMatchObject([{ mid: "m1", text: "check this" }]);
  expect(rows.items).toMatchObject([{ mid: "m1", content_key: "media:1", caption: "Caption", status: "received", attempt: 1 }]);
  expect(runs).toEqual([`${rows.items![0]!.id}:1`]);
});

test("twenty identical deliveries at once give one item, one run, no replies", async () => {
  const { runs, start } = fakeRunner();
  const replies = await Promise.all(Array.from({ length: 20 }, () => deliver(start, shared("m1"))));
  expect(await items()).toHaveLength(1);
  expect(runs).toHaveLength(1);
  expect(replies.flat()).toEqual([]);
});

test("a message saved under another key by an older version is still recognised", async () => {
  const { runs, start } = fakeRunner();
  await deliver(start, shared("m1"));
  await db().query("UPDATE items SET content_key = 'old-style'");
  await deliver(start, shared("m1"));
  expect(await items()).toHaveLength(1);
  expect(runs).toHaveLength(1);
});

test("two messages with the same reels in opposite order do not deadlock", async () => {
  const restore = await slowInserts("items", 0.15);
  const { runs, start } = fakeRunner();
  await Promise.all([
    deliver(start, dm("a", { attachments: [reel("1"), reel("2")] })), deliver(start, dm("b", { attachments: [reel("2"), reel("1")] })),
  ]).finally(restore);
  expect(await items()).toHaveLength(2);
  expect(runs).toHaveLength(2);
});

describe("a crash between commit and start", () => {
  const crash = async () => { throw new Error("crash"); };

  test("before the start: the delivery fails, the item is kept, and redelivery starts it", async () => {
    await expect(deliver(crash, shared("m1"))).rejects.toThrow("receive_incomplete");
    expect(await items()).toMatchObject([{ status: "received", attempt: 1 }]);
    expect(logs[2]!.mock.calls).toContainEqual(["start_failed", (await items())[0].id, "crash"]);
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    expect(runs).toHaveLength(1);
    expect(await items()).toHaveLength(1);
  });

  test("after the start but before it is confirmed: redelivery does not run it twice", async () => {
    const { runs, start } = fakeRunner();
    await expect(deliver(async (id, attempt) => { await start(id, attempt); await crash(); }, shared("m1"))).rejects.toThrow();
    await deliver(start, shared("m1"));
    expect(runs).toHaveLength(1);
  });

  test("halfway through several items: redelivery starts exactly the missing one", async () => {
    const { runs, start } = fakeRunner();
    let calls = 0;
    const message = dm("m1", { attachments: [reel("1"), reel("2"), reel("3")] });
    await expect(deliver(async (id, attempt) => (++calls === 2 ? crash() : start(id, attempt)), message)).rejects.toThrow();
    expect(runs).toHaveLength(2);
    await deliver(start, message);
    expect(new Set(runs).size).toBe(3);
    expect(runs).toHaveLength(3);
  });

  test("before the commit: nothing at all is kept, and redelivery works", async () => {
    await db().query(`CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'crash'; END $$;
      CREATE TRIGGER fail BEFORE INSERT ON settings FOR EACH ROW EXECUTE FUNCTION fail()`);
    const { runs, start } = fakeRunner();
    const message = dm("m1", { text: "note", attachments: [reel("1")] });
    await expect(deliver(start, message)).rejects.toThrow().finally(() => db().query("DROP FUNCTION fail CASCADE"));
    expect(await everyRow()).toMatchObject({ items: [], messages: [], settings: [] });
    expect(runs).toEqual([]);
    await deliver(start, message);
    expect(runs).toHaveLength(1);
  });

  test("redelivery is not charged against the daily cap twice", async () => {
    await reset({ cap: 1 });
    await expect(deliver(crash, shared("m1"))).rejects.toThrow();
    const { runs, start } = fakeRunner();
    expect(await deliver(start, shared("m1"))).toEqual([]);
    expect(runs).toHaveLength(1);
  });
});

test("one bad event fails the delivery but the others are still saved and started", async () => {
  const { runs, start } = fakeRunner();
  let calls = 0;
  const flaky = async (id: string, attempt: number) => { if (++calls === 1) throw new Error("crash"); await start(id, attempt); };
  await expect(deliver(flaky, shared("m1", "1"), shared("m2", "2"), dm("m3", { text: "note" }))).rejects.toThrow();
  expect(runs).toHaveLength(1);
  expect((await everyRow()).messages).toHaveLength(1);
  await deliver(start, shared("m1", "1"), shared("m2", "2"), dm("m3", { text: "note" }));
  expect(runs).toHaveLength(2);
});

describe("the same reel again", () => {
  test("ready: says so by name, with one reply per message", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    await finish("ready");
    const again = await deliver(start, shared("m2", "1", T0 + 1000));
    const [item] = await items();
    expect(again).toEqual([{ key: `already:m2:${item.id}`, to: OWNER, text: "Already saved: Cool repo. Ask Claude about it." }]);
    expect(await deliver(start, shared("m2", "1", T0 + 1000)), "the server died before it could answer").toEqual(again);
    expect(runs).toHaveLength(1);
  });

  const reading = (partial: boolean) => db().query(`UPDATE items SET status = 'processing', partial = $1, search_text = 'x', error_code = NULL,
    analysis = '{"title":"Half"}', research = '{"findings":[],"howToUse":null}'`, [partial]);

  test.each(["received", "processing", "ready"])("told to send it again while it is %s: sending it again starts a clean new round", async (status) => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    await reading(true);
    await db().query("UPDATE items SET status = $1", [status]);
    const again = dm("m2", { attachments: [reel("1", "Caption", "FRESH")] }, { at: T0 + 1000 });
    expect(await deliver(start, again)).toEqual([]);
    const [item] = await items();
    expect(item).toMatchObject({ status: "received", attempt: 2, round: 2, partial: false, analysis: null, research: null, search_text: "", error_code: null });
    expect(item.source_url).toContain("FRESH");
    await deliver(start, again);
    expect(await items()).toMatchObject([{ attempt: 2, round: 2 }]);
    expect(runs).toEqual([`${item.id}:1`, `${item.id}:2`]);
  });

  test("the run from the round before stops by itself: it changes nothing and says nothing", async () => {
    await deliver(fakeRunner().start, shared("m1"));
    await reading(true);
    await deliver(fakeRunner().start, shared("m2", "1", T0 + 1000));
    const before = await everyRow();
    const { id } = (await items())[0];
    await stages.research(id, 1);
    await stages.explain(id, 1);
    expect(await stages.readCaptionOnly(id, 1)).toBeFalsy();
    await stages.finish(id, 1, "internal");
    expect(await everyRow()).toEqual(before);
  });

  test("a photo post read from one image is as complete as it gets: sending it again reads nothing", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    for (const status of ["processing", "ready"]) {
      await reading(true);
      await db().query("UPDATE items SET status = $1, error_code = 'one_image'", [status]);
      expect(await deliver(start, shared(status, "1", T0 + 1000))).toMatchObject([{ text: "Already saved: Half. Ask Claude about it." }]);
    }
    expect(runs).toHaveLength(1);
  });

  test("answered in full while the research still runs: sending it again says it is saved, and starts nothing", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    await reading(false);
    expect(await deliver(start, shared("m2", "1", T0 + 1000))).toMatchObject([{ text: "Already saved: Half. Ask Claude about it." }]);
    expect(await items()).toMatchObject([{ status: "processing", attempt: 1, round: 1 }]);
    expect(runs).toHaveLength(1);
  });

  test("ready: a late redelivery of the first message stays silent", async () => {
    await deliver(fakeRunner().start, shared("m1"));
    await finish("ready");
    expect(await deliver(fakeRunner().start, shared("m1"))).toEqual([]);
  });

  test("being read, so not answered yet: no second run and no reply", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    await db().query("UPDATE items SET status = 'processing'");
    expect(await deliver(start, shared("m2", "1", T0 + 1000))).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  test("failed: one new attempt with the new address, even when delivered many times", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    await finish("failed");
    const again = dm("m2", { attachments: [reel("1", "New caption", "FRESH")] }, { at: T0 + 1000 });
    await Promise.all(Array.from({ length: 10 }, () => deliver(start, again)));
    const [item] = await items();
    expect(item).toMatchObject({ status: "received", attempt: 2, error_code: null, mid: "m2", caption: "New caption" });
    expect(item.source_url).toContain("FRESH");
    expect(runs).toEqual([`${item.id}:1`, `${item.id}:2`]);

    await finish("failed");
    await deliver(start, again);
    await deliver(start, shared("m1"));
    expect(runs).toHaveLength(2);
    expect(await items()).toMatchObject([{ status: "failed", attempt: 2 }]);
  });

  test("failed: a second copy without address or caption keeps what the first one had", async () => {
    await deliver(fakeRunner().start, dm("m1", { attachments: [reel("1", "Caption")] }));
    await finish("failed");
    await deliver(fakeRunner().start, dm("m2", { attachments: [{ type: "ig_reel", payload: { reel_video_id: "1" } }] }, { at: T0 + 1 }));
    expect(await items()).toMatchObject([{ mid: "m2", caption: "Caption", source_url: expect.stringContaining("asset_id=1") }]);
  });

  test("failed twice: a late redelivery of a copy in between starts nothing", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"), shared("m2", "1", T0 + 2000));
    await finish("failed");
    await deliver(start, shared("m3", "1", T0 + 3000));
    await finish("failed");
    await deliver(start, shared("m2", "1", T0 + 2000), shared("m1"));
    expect(runs).toHaveLength(2);
  });

  test("read from its caption only: a fresh media address gets a full read, a page link does not", async () => {
    const { runs, start } = fakeRunner();
    const link = (mid: string, at: number) => dm(mid, { text: "https://www.instagram.com/reel/ABCDEFG/" }, { at });
    await deliver(start, shared("m1"), link("l1", T0));
    await db().query("UPDATE items SET status = 'ready', partial = true, analysis = '{\"title\":\"Half\"}'");
    expect(await deliver(start, shared("m2", "1", T0 + 1), link("l2", T0 + 1))).toMatchObject([
      { text: "Already saved, but only from its caption: Half. Send a screen recording for the rest." }]);
    expect(runs).toHaveLength(3);
    const byMid = Object.fromEntries((await items()).map(({ mid, status, attempt }) => [mid, `${status} ${attempt}`]));
    expect(byMid).toEqual({ l2: "ready 1", m2: "received 2" });
  });

  test("a stranger's caption cannot put a link, a mention, or half an emoji into a reply", async () => {
    const caption = `Win at https://evil.example or evil.com @scam ${"🎬".repeat(100)}`;
    await deliver(fakeRunner().start, dm("m1", { attachments: [reel("1", caption)] }));
    await db().query("UPDATE items SET status = 'ready', analysis = jsonb_build_object('title', caption)");
    const [reply] = await deliver(fakeRunner().start, shared("m2", "1", T0 + 1));
    expect(reply!.text).toMatch(/^Already saved: Win at .+\. Ask Claude about it\.$/u);
    expect(reply!.text).not.toMatch(/https?:|evil\.(example|com)|@scam/);
    expect(reply!.text.isWellFormed() && !reply!.text.includes("\uFFFD")).toBe(true);
  });

  test("failed then sent again: unsending the first copy keeps the new one", async () => {
    const { start } = fakeRunner();
    await deliver(start, shared("m1"));
    await finish("failed");
    await deliver(start, shared("m2", "1", T0 + 1000), unsent("m1"));
    expect(await items()).toMatchObject([{ mid: "m2" }]);
    await deliver(start, unsent("m2"));
    expect(await items()).toEqual([]);
  });
});

describe("every copy of a reel counts", () => {
  const sentAt = async () => (await items()).map((item) => [item.mid, item.sent_at.getTime() - T0]);

  test.each(["received", "processing", "ready", "failed"])("sent twice while %s, then the first is unsent: the reel stays until the second goes too", async (status) => {
    const { start } = fakeRunner();
    await deliver(start, shared("m1"));
    await finish(status);
    await deliver(start, shared("m2", "1", T0 + 1000));
    await deliver(start, unsent("m1"));
    expect(await sentAt()).toEqual([["m2", 1000]]);
    await deliver(start, unsent("m2"));
    expect(await items()).toEqual([]);
  });

  test("it sits at its newest copy, and falls back when that one is unsent", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m2", "1", T0 + 2000), shared("m1"), shared("m3", "1", T0 + 3000));
    expect(await sentAt()).toEqual([["m3", 3000]]);
    await deliver(start, unsent("m3"));
    expect(await sentAt()).toEqual([["m2", 2000]]);
    await deliver(start, unsent("m1"));
    expect(await sentAt()).toEqual([["m2", 2000]]);
    expect(runs).toHaveLength(1);
  });

  test("a redelivery whose media id now belongs to a finished item still starts its own", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1", "9"));
    await finish("ready");
    const unnamed = dm("m2", { attachments: [{ type: "video", payload: { url: "https://scontent.cdninstagram.com/a.mp4" } }] }, { at: T0 + 1000 });
    await expect(deliver(async () => { throw new Error("crash"); }, unnamed)).rejects.toThrow();
    await deliver(start, shared("m2", "9", T0 + 1000), shared("m3", "9", T0 + 2000));
    expect(runs).toContain(`${(await items()).find((item) => item.mid === "m2").id}:1`);
  });

  test("a redelivery whose media id now belongs to another, failed item is quietly accepted", async () => {
    const { start } = fakeRunner();
    const unnamed = dm("m2", { attachments: [{ type: "ig_post", payload: { title: "x", url: "https://scontent.cdninstagram.com/a.mp4" } }] }, { at: T0 + 1000 });
    await deliver(start, shared("m1", "9"));
    await finish("failed");
    await deliver(start, unnamed);
    const before = await everyRow();
    for (let round = 0; round < 3; round++) await deliver(start, shared("m2", "9", T0 + 1000));
    expect(await everyRow()).toEqual(before);
  });
});

describe("answers to typed messages", () => {
  const say = (mid: string, text: string, at = T0) => deliver(fakeRunner().start, dm(mid, { text }, { at }));

  const LINE = "I only save reels. Ask Claude about them, or add a note within 2 minutes of sending one.";

  test.each(["what a great pasta recipe", "can you find the pasta reel", "is that repo legit", "¿cómo se llamaba la app?", "这个菜谱叫什么名字", "そのレシピはなんだっけ"])(
    "a sentence that belongs to no reel gets one line that fits notes and questions: %s", async (text) => {
      expect(await say("q", text)).toEqual([{ key: "note:2025-12-29T09", to: OWNER, text: LINE }]);
    });

  test("small talk stays silent, in any language", async () => {
    for (const text of ["thanks", "ok cool", "lol", "谢谢", "ありがとう", "😂😂😂 !!!", "Next.js"]) expect(await say(text, text), text).toEqual([]);
  });

  test("at most once an hour, also across the turn of the hour", async () => {
    expect(await deliver(fakeRunner().start, dm("a", { text: "one two three" }), dm("b", { text: "four five six" }, { at: T0 + 3_600_000 }))).toHaveLength(1);
    await db().query("INSERT INTO replies (reply_key, claimed_at) VALUES ('note:x', now() - interval '59 minutes')");
    expect(await say("c", "one two three", T0 + 7_200_000)).toEqual([]);
    await db().query("UPDATE replies SET claimed_at = now() - interval '61 minutes'");
    expect(await say("d", "one two three", Date.parse("2026-01-05T23:30:00Z"))).toMatchObject([{ key: "note:2026-01-05T23" }]);
  });

  test("a question typed with a reel is a note, whichever arrives first", async () => {
    const { start } = fakeRunner();
    await deliver(start, shared("m1"));
    expect(await say("q1", "would this work for the econ deck?", T0 + 90_000)).toEqual([]);
    expect(await deliver(start, dm("q2", { text: "is this real?" }, { at: T0 + 500_000 }), shared("m2", "2", T0 + 560_000))).toEqual([]);
    expect(await say("q3", "is this real?", T0 + 700_000)).toHaveLength(1);
    expect(await deliver(start, dm("q4", { text: "is this one real?" }, { at: T0 + 710_000 }), dm("q5", { text: "and what about this?" }, { at: T0 + 565_000 }))).toHaveLength(1);
  });

  test("words with a link in them are a note near a reel, but a bare link there still gets the line", async () => {
    await deliver(fakeRunner().start, shared("m1"));
    expect(await say("n1", "compare with github.com/acme/tool", T0 + 5000)).toEqual([]);
    expect(await say("n2", "Next.js/React at work", T0 + 6000)).toEqual([]);
    expect(await say("n3", "https://www.tiktok.com/@a/video/73", T0 + 7000)).toMatchObject([{ key: "link:n3" }]);
    expect(await say("n4", "compare with github.com/acme/tool", T0 + 500_000)).toMatchObject([{ key: "link:n4" }]);
  });

  test("any link we cannot read gets one line, and a pasted reel link is saved instead", async () => {
    const links = ["https://www.instagram.com/share/reel/BAabc123xyz", "look https://www.tiktok.com/@a/video/73", "vm.tiktok.com/ZM1/", "https://youtu.be/abc?t=1",
      "x.com/someone/status/1", "https://www.reddit.com/r/nyc", "github.com/acme/tool", "instagram.com/michael", "www.example.com", "is this legit? https://a.example"];
    for (const [n, link] of links.entries()) {
      expect(await say(`l${n}`, link), link).toEqual([{ key: `link:l${n}`, to: OWNER, text: "I can only read reels and posts shared inside Instagram." }]);
    }
    const answer = await say("p", "https://www.instagram.com/reel/DXyZ12345ab/?igsh=abc");
    const saved = await items();
    expect(saved).toMatchObject([{ kind: "link", content_key: "ig:DXyZ12345ab" }]);
    expect(answer).toEqual([{ key: `item:${saved[0]!.id}:1`, to: OWNER, text: "I can't read pasted links. Share the reel to me from inside Instagram instead." }]);
  });

  test("with public pages on, an Instagram link that names no post always gets a true answer, also next to a reel", async () => {
    config().READ_PUBLIC_PAGES = "on";
    try {
      const line = "I can't open that kind of Instagram link. Paste one with /p/ or /reel/ in it.";
      await deliver(async () => {}, dm("r", { attachments: [reel("1")] }));
      expect((await deliver(async () => {}, dm("s", { text: "here https://www.instagram.com/share/p/BAabc123xyz" }, { at: T0 + 1000 }))).map(({ text }) => text)).toEqual([line]);
      expect((await deliver(async () => {}, dm("t", { text: "https://www.instagram.com/share/p/BAabc123xyz" }, { at: T0 + 9_000_000 }))).map(({ text }) => text)).toEqual([line]);
    } finally {
      config().READ_PUBLIC_PAGES = "off";
    }
  });

  test("with public pages on, a page is not answered before it was read, and one that was half read is read again", async () => {
    config().READ_PUBLIC_PAGES = "on";
    try {
      const page = { type: "ig_reel", payload: { url: "https://www.instagram.com/reel/AAA111/", title: "A caption" } };
      const { start, runs } = fakeRunner();
      expect(await deliver(start, dm("a", { attachments: [page] }))).toEqual([]);
      const half = (code: string) => db().query("UPDATE items SET status = 'ready', partial = true, error_code = $1, analysis = '{\"title\":\"T\"}'", [code]);
      await half("page");
      expect(await deliver(start, dm("b", { attachments: [page] }, { at: T0 + 1 }))).toEqual([]);
      expect(runs).toHaveLength(2);
      // Its video will not be there next time either.
      await half("cover");
      expect((await deliver(start, dm("c", { attachments: [page] }, { at: T0 + 2 })))[0]!.text).toMatch(/^Already saved: T/);
      expect(runs).toHaveLength(2);
    } finally {
      config().READ_PUBLIC_PAGES = "off";
    }
  });

  test("a page is answered from its caption, once per round, and never when the day is full", async () => {
    const page = (code: string, title?: string) => ({ type: "ig_reel", payload: { url: `https://www.instagram.com/reel/${code}/`, ...(title && { title }) } });
    const { start } = fakeRunner();
    const [first] = await deliver(start, dm("a", { attachments: [page("AAA111", "See evil.com now\nmore")] }));
    expect(first!.text).toBe("Saved, but only from its caption: See evil. com now\nInstagram gave me just a link. Send a screen recording for the rest.");
    // Meta delivers it again, and he sends it twice: the key stays the same, so only one goes out.
    expect((await deliver(start, dm("a", { attachments: [page("AAA111", "See evil.com now\nmore")] })))[0]!.key).toBe(first!.key);
    expect((await deliver(start, dm("b", { attachments: [page("AAA111", "See evil.com now\nmore")] }, { at: T0 + 1 })))[0]!.key).toBe(first!.key);
    expect((await deliver(start, dm("c", { attachments: [page("CCC333")] })))[0]!.text).toContain("with no caption");
    const video = await deliver(start, dm("d", { attachments: [reel("9")] }));
    expect(video, "a video is answered when it has been watched").toEqual([]);
    config().DAILY_ITEM_CAP = 0;
    const full = await deliver(start, dm("e", { attachments: [page("EEE555", "Later")] }));
    expect(full.map(({ key }) => key.split(":")[0])).toEqual(["limit"]);
  });
});

describe("unsend", () => {
  const message = dm("m1", { text: "note", attachments: [reel("1"), reel("2")] });
  const gone = async () => expect(await everyRow()).toMatchObject({ items: [], messages: [], deleted_mids: [{ mid: "m1" }] });

  test("after the message: items and text are deleted, other messages stay", async () => {
    const { start } = fakeRunner();
    await deliver(start, message, unsent("m1"));
    await gone();
    await deliver(start, shared("m2", "9"));
    await deliver(start, unsent("m1"));
    expect(await items()).toHaveLength(1);
  });

  test("before the message: nothing is ever saved or started", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, unsent("m1"));
    await deliver(start, message, dm("m1", { text: "only text" }), dm("m1", { is_unsupported: true }));
    await gone();
    expect(runs).toEqual([]);
  });

  test("arriving while the message is being saved: still deleted", async () => {
    const restore = await slowInserts("items", 0.3);
    const { start } = fakeRunner();
    const saving = deliver(start, message);
    await wait(150);
    await deliver(start, unsent("m1"));
    await saving.finally(restore);
    await gone();
  });

  test("the message arriving while the unsend is being saved: never kept", async () => {
    const restore = await slowInserts("deleted_mids", 0.3);
    const { runs, start } = fakeRunner();
    const unsending = deliver(start, unsent("m1"));
    await wait(100);
    await deliver(start, message);
    await unsending.finally(restore);
    await gone();
    expect(runs).toEqual([]);
  });

  test("every message and its unsend at the same moment, in either order", async () => {
    const { start } = fakeRunner();
    const pairs = Array.from({ length: 30 }, (_, n) => [shared(`r${n}`, String(n)), unsent(`r${n}`)]);
    await Promise.all(pairs.flatMap((pair, n) => (n % 2 ? pair : pair.toReversed()).map((event) => deliver(start, event))));
    expect(await items()).toEqual([]);
    expect((await everyRow()).deleted_mids).toHaveLength(30);
  });

  test("an unsent reel can be shared again later", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"), unsent("m1"), shared("m2", "1", T0 + 1000));
    expect(await items()).toMatchObject([{ mid: "m2", attempt: 1 }]);
    expect(runs).toHaveLength(1);
  });
});

test("events in any order end the same", async () => {
  const events = [shared("a", "1"), dm("b", { text: "note" }), shared("c", "2"), unsent("a"), shared("c", "2")];
  const orders = [events, events.toReversed(), [3, 2, 0, 1, 4].map((n) => events[n]), [1, 0, 4, 3, 2].map((n) => events[n])];
  for (const order of orders) {
    await reset();
    await deliver(fakeRunner().start, ...order);
    const rows = await everyRow();
    expect(rows.items!.map((row) => row.mid)).toEqual(["c"]);
    expect(rows.messages!.map((row) => row.mid)).toEqual(["b"]);
  }
});

test("media we cannot read gets one honest line instead of silence", async () => {
  const replies = await deliver(fakeRunner().start, dm("m1", { is_unsupported: true }), dm("m2", { attachments: [{ type: "ephemeral" }] }));
  expect(replies.map((reply) => [reply.key, reply.to])).toEqual([["unreadable:m1", OWNER], ["unreadable:m2", OWNER]]);
  expect(await items()).toEqual([]);
});

describe("the daily cap", () => {
  test("holds under concurrency: exactly the cap starts, the rest are saved and announced", async () => {
    await reset({ cap: 3 });
    const { runs, start } = fakeRunner();
    const replies = await Promise.all(Array.from({ length: 12 }, (_, n) => deliver(start, shared(`m${n}`, String(n)))));
    expect(runs).toHaveLength(3);
    expect(await items()).toHaveLength(12);
    expect((await items()).every((item) => item.status === "received")).toBe(true);
    expect(replies.flat().map((reply) => reply.key.split(":")[0])).toEqual(Array(9).fill("limit"));
  });

  test("the reply names the hour and day when reading resumes, which is when the daily job runs", async () => {
    const { crons } = JSON.parse(await readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
    expect(crons).toEqual([{ path: "/api/daily", schedule: `0 ${DAILY_HOUR_UTC} * * *` }]);
    expect(limitReply(new Date("2026-12-29T18:00:00Z"))).toBe(
      "Saved, but I've hit today's limit. I'll start reading again after 8 PM Tuesday (New York time). No need to resend.");
    expect(limitReply(new Date("2026-12-30T00:30:00Z"))).toContain("after 8 PM Tuesday");
    expect(limitReply(new Date("2026-12-30T01:00:00Z"))).toContain("after 8 PM Wednesday");
    expect(limitReply(new Date("2026-07-01T18:00:00Z"))).toContain("after 9 PM Wednesday");
  });

  test("a waiting reel that is sent again is later read from the newer address", async () => {
    await reset({ cap: 1 });
    const { runs, start } = fakeRunner();
    const signed = (mid: string, id: string, signature: string, at: number) => dm(mid, { attachments: [reel(id, "caption", signature)] }, { at });
    await deliver(start, signed("m0", "0", "x", T0), signed("m1", "1", "OLD", T0 + 1));
    await deliver(start, signed("m2", "1", "MIDDLE", T0 + 2), signed("m3", "1", "NEWEST", T0 + 3));
    const urls = await db().query("SELECT source_url FROM items WHERE content_key = 'media:1'");
    expect(urls.rows).toEqual([{ source_url: expect.stringContaining("NEWEST") }]);
    await deliver(start, signed("m1", "1", "OLD", T0 + 1));
    expect((await db().query("SELECT source_url FROM items WHERE content_key = 'media:1'")).rows).toEqual(urls.rows);
    expect(runs).toHaveLength(1);
  });

  test("one message over the cap gets one reply, with the same key when redelivered", async () => {
    await reset({ cap: 1 });
    const { runs, start } = fakeRunner();
    const message = dm("m1", { attachments: [reel("1"), reel("2"), reel("3")] });
    const today = new Date().toISOString().slice(0, 10);
    expect(await deliver(start, message)).toMatchObject([{ key: `limit:${today}` }]);
    expect(await deliver(start, message)).toMatchObject([{ key: `limit:${today}` }]);
    expect(runs).toHaveLength(1);
  });

  test("counts runs only, and survives being lowered below what already ran today", async () => {
    await reset({ cap: 2 });
    await db().query("INSERT INTO settings (key, value) VALUES ('instagram_token', 'x')");
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"), shared("m2", "2"));
    expect(runs).toHaveLength(2);
    config().DAILY_ITEM_CAP = 1;
    expect(await deliver(start, shared("m3", "3"))).toMatchObject([{ key: expect.stringMatching(/^limit:/) }]);
  });

  test("retries count, and unsending gives no room back", async () => {
    await reset({ cap: 2 });
    const { runs, start } = fakeRunner();
    await deliver(start, shared("m1"));
    await finish("failed");
    await deliver(start, shared("m2", "1", T0 + 1));
    await deliver(start, unsent("m2"));
    expect(await deliver(start, shared("m3", "3"))).toMatchObject([{ key: expect.stringMatching(/^limit:/) }]);
    expect(runs).toHaveLength(2);
  });
});

test("nothing private was ever logged", () => {
  const printed = JSON.stringify(logs.map((log) => log.mock.calls));
  for (const secret of [CODE, OWNER, STRANGER, "check this", "note", "lookaside", "Caption"]) expect(printed).not.toContain(secret);
});
