import * as fc from "fast-check";
import { expect, test } from "vitest";
import type { IncomingEvent, IncomingItem } from "../types.ts";
import { parseEvents, parseJson } from "./parse.ts";
import { ACCOUNT, delivery, dm, lookaside, OWNER, reel, T0 } from "./payloads.fixture.ts";

const parse = (body: unknown) => parseEvents(parseJson(JSON.stringify(body)), ACCOUNT);
const itemsOf = (events: IncomingEvent[]): IncomingItem[] => events.flatMap((event) => (event.type === "items" ? event.items : []));
const only = (attachment: object) => itemsOf(parse(delivery(dm("m1", { attachments: [attachment] }))))[0];
const linked = (text: string) => itemsOf(parse(delivery(dm("m1", { text }))));

test("a shared reel becomes one item with its caption and media address", () => {
  expect(parse(delivery(dm("m1", { attachments: [reel("18100000000000001", "Try this repo")] })))).toEqual([{
    type: "items", senderId: OWNER, mid: "m1", text: null, sentAt: new Date(T0),
    items: [{
      mid: "m1", attachmentIndex: 0, contentKey: "media:18100000000000001", kind: "ig_reel",
      sourceUrl: lookaside("18100000000000001"), caption: "Try this repo", sentAt: new Date(T0),
    }],
  }]);
});

test.each([["ig_reel", "ig_reel"], ["reel", "ig_reel"], ["ig_post", "ig_post"], ["share", "ig_post"], ["video", "video"], ["image", "image"]])(
  "%s is read as %s", (type, kind) => {
    expect(only({ type, payload: { url: lookaside("181") } })).toMatchObject({ kind, contentKey: "media:181" });
  });

test("a legacy share of a reel is still a reel", () => {
  expect(only({ type: "share", payload: { reel_video_id: "7" } })?.kind).toBe("ig_reel");
  expect(only({ type: "share", payload: { url: "https://www.instagram.com/reel/DAbc_12-xyz/" } })?.kind).toBe("ig_reel");
});

test("the same reel has the same key however it arrives", () => {
  const page = "https://www.instagram.com/reel/DAbc_12-xyz/";
  const keys = [
    only({ type: "ig_reel", payload: { url: page } }), only({ type: "ig_reel", payload: { url: `${page}?igsh=abc`, reel_video_id: "9" } }),
    ...["instagram.com/reels/DAbc_12-xyz", "look (https://m.instagram.com/p/DAbc_12-xyz/?x=1).", "https://WWW.Instagram.com/some.user/reel/DAbc_12-xyz/",
      "http://instagram.com/reel/DAbc_12-xyz, wow"].flatMap(linked),
  ].map((item) => item?.contentKey);
  expect(keys).toEqual(Array(6).fill("ig:DAbc_12-xyz"));

  const byMedia = [reel("55", "a", "SIG1"), reel("55", "b", "SIG2"), { type: "ig_reel", payload: { url: lookaside("55") } },
    { type: "share", payload: { ig_post_media_id: "55" } }, { type: "ig_post", payload: { id: "55" } }].map((a) => only(a)?.contentKey);
  expect(byMedia).toEqual(Array(5).fill("media:55"));
});

test("shortcodes keep their case, because case tells two reels apart", () => {
  expect(linked("instagram.com/reel/ABCDEFG instagram.com/reel/abcdefg").map((item) => item.contentKey)).toEqual(["ig:ABCDEFG", "ig:abcdefg"]);
});

test("links that are not a reel or post stay plain text", () => {
  for (const text of ["evilinstagram.com/reel/ABCDEFG", "https://instagram.com.evil.com/reel/ABCDEFG", "https://evil.com/instagram.com/reel/ABCDEFG",
    "instagram.com/michael", "instagram.com/reels/audio/123456", "instagram.com/share/reel/ABCDEFG", "hello"]) {
    expect(parse(delivery(dm("m1", { text }))), text).toEqual([{ type: "text", senderId: OWNER, mid: "m1", text, sentAt: new Date(T0) }]);
  }
});

test("a key never holds signed URL parts, even when nothing else identifies the media", () => {
  const item = only({ type: "video", payload: { url: "https://scontent.cdninstagram.com/v.mp4?oh=SECRETSIG&oe=1" } });
  expect(item?.contentKey).toBe("mid:m1:0");
  expect(only(reel("1", "c", "SECRETSIG"))?.contentKey).not.toContain("SECRETSIG");
  expect(only({ type: "share", payload: { url: "https://lookaside.fbsbx.com/x/?asset_id=18139494541428835=SECRETSIG" } })?.contentKey).toBe("media:18139494541428835");
});

test("only https addresses are kept", () => {
  for (const url of ["http://lookaside.fbsbx.com/?asset_id=1", "javascript:alert(1)", "file:///etc/passwd", "nonsense", 7, null]) {
    expect(only({ type: "video", payload: { url } })?.sourceUrl, String(url)).toBeNull();
  }
});

test("one post sent as both share and ig_post is one item with the fuller details", () => {
  const events = parse(delivery(dm("m1", { attachments: [
    { type: "share", payload: { url: lookaside("5") } }, { type: "ig_post", payload: { ig_post_media_id: "5", title: "Caption" } },
  ] })));
  expect(itemsOf(events)).toHaveLength(1);
  expect(itemsOf(events)[0]).toMatchObject({ caption: "Caption", sourceUrl: lookaside("5") });
});

test("IDs above 2^53 sent as bare numbers stay exact and distinct", () => {
  const raw = (id: string) => `{"entry":[{"id":${ACCOUNT},"messaging":[{"sender":{"id":900719925474099301},"recipient":{"id":${ACCOUNT}},
    "timestamp":${T0},"message":{"mid":"m1","attachments":[{"type":"ig_reel","payload":{"reel_video_id":${id}}}]}}]}]}`;
  const read = (id: string) => parseEvents(parseJson(raw(id)), ACCOUNT);
  expect(read("18139494541428835")[0]?.senderId).toBe("900719925474099301");
  expect(itemsOf(read("18139494541428835"))[0]?.contentKey).toBe("media:18139494541428835");
  expect(itemsOf(read("18139494541428837"))[0]?.contentKey).toBe("media:18139494541428837");
});

test("big numbers survive for any 64-bit ID", async () => {
  await fc.assert(fc.property(fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), (id) => String(parseJson(`${id}`)) === String(id)));
});

test("echoes, self tests, reactions, reads, edits and other accounts are dropped", () => {
  const base = { sender: { id: OWNER }, recipient: { id: ACCOUNT }, timestamp: T0 };
  expect(parse(delivery(
    dm("e", { text: "hi", is_echo: true }), dm("s", { text: "hi", is_self: true }), dm("a", { text: "hi" }, { from: ACCOUNT }),
    { ...base, reaction: { mid: "m", action: "react" } }, { ...base, read: { mid: "m" } }, { ...base, message_edit: { mid: "m", text: "x" } },
    { ...dm("r", { text: "hi" }), recipient: { id: "1" } }, { ...dm("p", { text: "hi" }), is_self: true }, dm("h", { admin_text: "handoff" }),
  ))).toEqual([]);
  expect(parse({ entry: [{ id: "1", messaging: [dm("m", { text: "hi" })] }] })).toEqual([]);
});

test("unsupported or disappearing media is reported as a message with no readable items", () => {
  for (const message of [{ is_unsupported: true }, { attachments: [{ type: "ephemeral" }] }, { attachments: [{ type: "audio", payload: {} }] }, {}]) {
    expect(parse(delivery(dm("m1", message)))).toEqual([{ type: "items", senderId: OWNER, mid: "m1", items: [], text: null, sentAt: new Date(T0) }]);
  }
});

test("a real message is kept even when Meta adds its own note to it", () => {
  expect(parse(delivery(dm("m1", { text: "hi", admin_text: "note" })))).toMatchObject([{ type: "text", text: "hi" }]);
});

test("an unsend carries no content, whatever else is attached", () => {
  expect(parse(delivery(dm("m1", { is_deleted: true, text: "x", attachments: [reel("1")] })))).toEqual([{ type: "deleted", senderId: OWNER, mid: "m1" }]);
});

test("a batch keeps its order across entries and unknown neighbours", () => {
  const entry = (...messaging: unknown[]) => ({ id: ACCOUNT, messaging });
  const body = { entry: [entry(dm("1", { text: "a" }), 7, null, { new_thing: {} }), entry(dm("2", { attachments: [reel("1")] }), dm("3", { is_deleted: true }))] };
  expect(parse(body).map((event) => [event.type, event.mid])).toEqual([["text", "1"], ["items", "2"], ["deleted", "3"]]);
});

test("the dashboard test shape is read too, with seconds for a timestamp", () => {
  const value = { ...dm("m1", { text: "hi" }), timestamp: String(T0 / 1000) };
  expect(parse({ entry: [{ id: ACCOUNT, changes: [{ field: "messages", value }, { field: "comments", value }] }] }))
    .toEqual([{ type: "text", senderId: OWNER, mid: "m1", text: "hi", sentAt: new Date(T0) }]);
});

test("characters Postgres refuses are removed, and odd times fall back to now", () => {
  const [event] = parse(delivery(dm("m\u00001", { text: "a\u0000b" }, { at: 9e15 })));
  expect(event).toMatchObject({ mid: "m1", text: "ab" });
  expect(Math.abs((event as { sentAt: Date }).sentAt.getTime() - Date.now())).toBeLessThan(5000);
});

test("a message id too long for a database index is dropped, whether it is long in letters or in bytes", () => {
  for (const [mid, count] of [["a".repeat(1000), 1], ["a".repeat(1001), 0], ["🎬".repeat(400), 0]] as const) {
    expect(parse(delivery(dm(mid, { text: "hi" })))).toHaveLength(count);
  }
});

test("never throws on arbitrary JSON", async () => {
  await fc.assert(fc.property(fc.jsonValue(), (body) => Array.isArray(parse(body))), { numRuns: 1000 });
});

test("never throws on almost-right JSON, and every event stays well formed", async () => {
  const junk = fc.jsonValue({ maxDepth: 2 });
  const or = <T>(good: fc.Arbitrary<T>) => fc.oneof({ weight: 4, arbitrary: good as fc.Arbitrary<unknown> }, { weight: 1, arbitrary: junk });
  const url = fc.oneof(fc.webUrl({ withQueryParameters: true }), fc.string(), fc.constant("https://www.instagram.com/reel/ABCDEFG/"), fc.constant(lookaside("5")));
  const attachment = fc.record({
    type: or(fc.constantFrom("ig_reel", "share", "video", "ephemeral", "__proto__", "constructor")),
    payload: or(fc.record({ url: or(url), title: or(fc.string({ unit: "binary" })), reel_video_id: or(fc.nat()), id: or(fc.string()) }, { requiredKeys: [] })),
  }, { requiredKeys: [] });
  const message = fc.record({
    mid: or(fc.string({ minLength: 1 })), text: or(fc.string({ unit: "binary" })), attachments: or(fc.array(or(attachment))), is_deleted: or(fc.boolean()),
  }, { requiredKeys: ["mid"] });
  const messaging = fc.record({
    sender: or(fc.constant({ id: OWNER })), recipient: or(fc.constant({ id: ACCOUNT })), timestamp: or(fc.double()), message: or(message),
  });
  await fc.assert(fc.property(fc.array(or(messaging)), (list) => {
    for (const event of parse(delivery(...list))) {
      expect(event.senderId).toMatch(/^\d+$/);
      expect(event.mid).toBeTruthy();
      if (event.type !== "deleted") expect(event.sentAt.getTime()).toBeGreaterThan(0);
      if (event.type !== "items") continue;
      expect(new Set(event.items.map((item) => item.contentKey)).size).toBe(event.items.length);
      for (const item of event.items) {
        expect(item.contentKey).toMatch(/^(ig:[\w-]+|media:\d+|mid:[^]*)$/);
        expect(item.sourceUrl ?? "https://").toMatch(/^https:/);
      }
    }
  }), { numRuns: 2000 });
}, 60_000);
