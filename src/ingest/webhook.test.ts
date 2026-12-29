import { beforeEach, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { ACCOUNT, delivery, dm, OWNER, reel, sign, STRANGER, T0 } from "./payloads.fixture.ts";
import { everyRow, items, reset } from "./testkit.fixture.ts";

const { startProcessing, sendReply, later } = vi.hoisted(() => ({
  startProcessing: vi.fn<(itemId: string, attempt: number) => Promise<void>>(),
  sendReply: vi.fn<(key: string, to: string, text: string) => Promise<void>>(),
  later: [] as Promise<void>[],
}));
vi.mock("../start.ts", () => ({ startProcessing }));
vi.mock("../instagram/send.ts", () => ({ sendReply }));
vi.mock("next/server", () => ({ after: (work: Promise<void>) => void later.push(work) }));
const { GET, POST, maxDuration } = await import("../../app/api/instagram/route.ts");

const logs = (["log", "warn", "error", "info"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const URL_ = "https://app.example/api/instagram";
const post = (body: BodyInit, signature?: string) => POST(new Request(URL_, {
  method: "POST", body, duplex: "half", ...(signature === undefined ? {} : { headers: { "x-hub-signature-256": signature } }),
} as RequestInit));
const send = (...messaging: unknown[]) => {
  const body = JSON.stringify(delivery(...messaging));
  return post(body, sign(body));
};

beforeEach(async () => {
  await reset();
  startProcessing.mockReset().mockResolvedValue();
  sendReply.mockReset().mockResolvedValue();
  later.length = 0;
});

test("200 comes only after the item is committed and its run is started", async () => {
  let savedAtStart = 0;
  startProcessing.mockImplementation(async () => { savedAtStart = (await items()).length; });
  expect((await send(dm("m1", { attachments: [reel("1")] }))).status).toBe(200);
  expect(savedAtStart).toBe(1);
  expect(startProcessing).toHaveBeenCalledWith((await items())[0].id, 1);
});

test("500 when the start is not confirmed, and the retry then succeeds", async () => {
  startProcessing.mockRejectedValueOnce(new Error("down"));
  const message = dm("m1", { attachments: [reel("1")] });
  expect((await send(message)).status).toBe(500);
  expect((await send(message)).status).toBe(200);
  expect(await items()).toHaveLength(1);
});

test("500 when the save fails", async () => {
  await db().query("ALTER TABLE items RENAME TO hidden");
  const response = await send(dm("m1", { attachments: [reel("1")] })).finally(() => db().query("ALTER TABLE hidden RENAME TO items"));
  expect(response.status).toBe(500);
  expect(startProcessing).not.toHaveBeenCalled();
});

test("when nothing can be saved, the reply work ends quietly instead of printing the database's error", async () => {
  later.length = 0;
  await db().query("ALTER TABLE owner RENAME TO hidden");
  const response = await send(dm("m1", { text: "hi" })).finally(() => db().query("ALTER TABLE hidden RENAME TO owner"));
  expect(response.status).toBe(500);
  expect(later).toHaveLength(1);
  await expect(later[0]!).resolves.toBeUndefined();
});

test("500 before Meta's five seconds when a start hangs", async () => {
  startProcessing.mockImplementation(() => new Promise(() => {}));
  const began = Date.now();
  expect((await send(dm("m1", { attachments: [reel("1")] }))).status).toBe(500);
  expect(Date.now() - began).toBeLessThan(4800);
});

test("a reply still goes out, once, when the answer to Meta came too late", async () => {
  await send(dm("m1", { attachments: [reel("1")] }));
  await db().query("UPDATE items SET status = 'ready', analysis = '{\"title\":\"T\"}'");
  later.length = 0;
  let release = () => {};
  startProcessing.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
  const late = [dm("m2", { attachments: [reel("1"), reel("2")] }, { at: T0 + 1000 })];
  expect((await send(...late)).status).toBe(500);
  const replying = Promise.all(later);
  release();
  await replying;
  expect(sendReply.mock.calls.map(([key]) => key)).toEqual([expect.stringMatching(/^already:m2:/)]);
  startProcessing.mockResolvedValue();
  later.length = 0;
  expect((await send(...late)).status).toBe(200);
  await Promise.all(later);
  // Worked out again in case we had died, under the same key, which sendReply sends only once.
  expect(new Set(sendReply.mock.calls.map(([key]) => key)).size).toBe(1);
}, 10_000);

test("401 for a missing, wrong, or reused signature, with nothing touched", async () => {
  const before = await everyRow();
  const body = JSON.stringify(delivery(dm("m1", { attachments: [reel("1")] })));
  for (const signature of [undefined, "", "sha256=00", sign(`${body} `), sign(body, "another-secret-value")]) {
    expect((await post(body, signature)).status).toBe(401);
  }
  expect(await everyRow()).toEqual(before);
  expect(startProcessing).not.toHaveBeenCalled();
});

test("a stranger gets a plain 200 and no trace", async () => {
  const before = await everyRow();
  expect((await send(dm("m1", { text: "hi", attachments: [reel("1")] }, { from: STRANGER }))).status).toBe(200);
  expect(await everyRow()).toEqual(before);
  expect(startProcessing).not.toHaveBeenCalled();
  await Promise.all(later);
  expect(sendReply).not.toHaveBeenCalled();
});

test("an oversized body is cut off while streaming, whatever its declared length", async () => {
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) { sent += 65_536; controller.enqueue(new Uint8Array(65_536)); },
  });
  expect((await post(endless, sign("forged"))).status).toBe(413);
  expect(sent).toBeLessThan(4.5 * 1024 * 1024 + 5 * 65_536);
});

test("signed bytes that are not JSON are acknowledged, because a retry would bring the same bytes", async () => {
  for (const body of ["", "{", "not json"]) expect((await post(body, sign(body))).status).toBe(200);
  expect(logs[2]!.mock.calls).toContainEqual(["webhook_invalid_json"]);
});

test("the signature covers the raw bytes, so emoji and escapes survive", async () => {
  const body = JSON.stringify(delivery(dm("m1", { text: "caf\u00e9 🎬" }))).replace("caf\u00e9", "caf\\u00e9");
  expect((await post(body, sign(body))).status).toBe(200);
  expect((await everyRow()).messages).toMatchObject([{ text: "café 🎬" }]);
});

test("a shared reel with a bare-number ID keeps every digit", async () => {
  const body = JSON.stringify(delivery(dm("m1", { attachments: [reel("18139494541428835")] }))).replace('"18139494541428835"', "18139494541428835");
  expect((await post(body, sign(body))).status).toBe(200);
  expect((await items())[0].content_key).toBe("media:18139494541428835");
});

test("a page is answered as soon as it is saved, while its run is still being started", async () => {
  startProcessing.mockImplementation(() => new Promise(() => {}));
  const page = { type: "ig_reel", payload: { title: "First line\nmore", url: "https://www.instagram.com/reel/ABC123/" } };
  const answered = send(dm("m1", { attachments: [page] }));
  await vi.waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1), { timeout: 2000 });
  const [item] = (await db().query("SELECT id, status FROM items")).rows;
  expect(sendReply.mock.calls[0]).toEqual([`item:${item.id}:1`, OWNER, expect.stringMatching(/^Saved, but only from its caption: First line\n/)]);
  expect((await answered).status).toBe(500);
});

test("a reply that hangs does not hold up the answer to Meta", async () => {
  sendReply.mockImplementation(() => new Promise(() => {}));
  expect((await send(dm("m1", { is_unsupported: true }))).status).toBe(200);
});

test("a reply problem never turns into a retry", async () => {
  sendReply.mockRejectedValue(new Error("db down"));
  expect((await send(dm("m1", { is_unsupported: true }), dm("m2", { is_unsupported: true }))).status).toBe(200);
  await Promise.all(later);
  expect(sendReply.mock.calls.map(([key, to]) => [key, to])).toEqual([["unreadable:m1", OWNER], ["unreadable:m2", OWNER]]);
});

test("a delivery for some other account is answered and noted, because it means our account id is wrong", async () => {
  const body = JSON.stringify(delivery(dm("m1", { text: "hi" }))).replaceAll(ACCOUNT, "1");
  expect((await post(body, sign(body))).status).toBe(200);
  expect(logs[1]!.mock.calls).toContainEqual(["webhook_nothing_for_us", "wrong_account_id"]);
});

test("whatever else is left out is named by a safe code too", async () => {
  const other = { ...dm("m1", { text: "hi" }), recipient: { id: "1" } };
  const cases: [string, unknown[]][] = [
    ["echo", [dm("m1", { text: "hi", is_echo: true })]], ["no_message", [{ ...dm("m1", {}), message: undefined, read: { mid: "m" } }]],
    ["wrong_account_id", [other]], ["echo,wrong_account_id", [dm("m1", { is_echo: true }), other]], ["empty", []],
  ];
  for (const [reason, messaging] of cases) {
    logs[1]!.mockClear();
    expect((await send(...messaging)).status).toBe(200);
    expect(logs[1]!.mock.calls).toEqual([["webhook_nothing_for_us", reason]]);
  }
});

test("a missing setting is named in the log, without its value", async () => {
  vi.resetModules();
  const key = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const fresh = await import("../../app/api/instagram/route.ts");
  const body = JSON.stringify(delivery(dm("m1", { text: "hi" })));
  const request = new Request(URL_, { method: "POST", body, headers: { "x-hub-signature-256": sign(body) } });
  expect((await fresh.POST(request)).status).toBe(500);
  process.env.GEMINI_API_KEY = key;
  expect(logs[2]!.mock.calls.at(-1)).toEqual(["webhook_not_saved", "Missing or invalid settings: GEMINI_API_KEY"]);
});

test("the platform leaves room to send replies after the answer", () => expect(maxDuration).toBe(60));

test("Meta's address check echoes the challenge only for the right token", async () => {
  const check = (query: Record<string, string>) => GET(new Request(`${URL_}?${new URLSearchParams(query)}`));
  const good = { "hub.mode": "subscribe", "hub.verify_token": "test-verify-token-value", "hub.challenge": "1158201444" };
  const response = await check(good);
  expect([response.status, await response.text(), response.headers.get("content-type")]).toEqual([200, "1158201444", "text/plain"]);
  for (const bad of [{ "hub.verify_token": "wrong" }, { "hub.mode": "x" }, { "hub.challenge": "<script>" }, { "hub.challenge": "" }]) {
    const refused = await check({ ...good, ...bad });
    expect([refused.status, await refused.text()]).toEqual([403, ""]);
  }
  expect((await check({})).status).toBe(403);
});

test("logs hold event names and item ids only", () => {
  const printed = JSON.stringify(logs.map((log) => log.mock.calls));
  for (const secret of ["hi", OWNER, STRANGER, ACCOUNT, "lookaside", "Caption", "secret", String(T0)]) expect(printed).not.toContain(`"${secret}`);
});
