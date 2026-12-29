import { createHmac } from "node:crypto";
import * as fc from "fast-check";
import { beforeEach, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { sendReply, trimToBytes } from "./send.ts";
import { saveToken } from "./token.ts";

const TOKEN = "IGAA-very-secret-token";
const network = vi.fn<typeof fetch>();
const errors = vi.spyOn(console, "error").mockImplementation(() => {});

beforeEach(async () => {
  vi.stubGlobal("fetch", network);
  network.mockReset().mockImplementation(async () => Response.json({ message_id: "x" }));
  errors.mockClear();
  await db().query("TRUNCATE replies, settings");
  await saveToken(TOKEN, new Date(Date.now() + 1e9));
});
const outcome = async (key: string) => (await db().query("SELECT outcome FROM replies WHERE reply_key = $1", [key])).rows[0]?.outcome;

test("sends to the documented endpoint, with the token only in the header and a proof of the app secret", async () => {
  await sendReply("k", "42", "Saved");
  const [address, init] = network.mock.calls[0]!;
  const url = new URL(String(address));
  expect(url.origin + url.pathname).toBe("https://graph.facebook.com/v27.0/17840000000000001/messages");
  expect([...url.searchParams]).toEqual([["appsecret_proof", createHmac("sha256", "test-meta-app-secret-value").update(TOKEN).digest("hex")]]);
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(JSON.parse(String(init?.body))).toEqual({ recipient: { id: "42" }, message: { text: "Saved" } });
  expect(await outcome("k")).toBe("sent");
});

test("twenty concurrent sends of one key reach Meta once", async () => {
  await Promise.all(Array.from({ length: 20 }, () => sendReply("k", "42", "Saved")));
  expect(network).toHaveBeenCalledTimes(1);
});

test("the claim is stored before Meta is called", async () => {
  let claimed: number | null = 0;
  network.mockImplementation(async () => {
    claimed = (await db().query("SELECT 1 FROM replies WHERE reply_key = 'k' AND outcome IS NULL")).rowCount;
    return Response.json({});
  });
  await sendReply("k", "42", "Saved");
  expect(claimed).toBe(1);
});

test.each([
  ["rejected", async () => new Response(TOKEN, { status: 400 })],
  ["unknown", async () => new Response("", { status: 500 })],
  ["unknown", () => Promise.reject(new TypeError(`failed with Bearer ${TOKEN}`))],
] as [string, () => Promise<Response>][])("a %s send is recorded, never thrown, never repeated, never leaks", async (expected, failure) => {
  network.mockImplementation(failure);
  await sendReply("k", "42", "Private words");
  await sendReply("k", "42", "Private words");
  expect(network).toHaveBeenCalledTimes(1);
  expect(await outcome("k")).toBe(expected);
  expect(errors.mock.calls).toEqual([[`reply_${expected}`]]);
  for (const secret of [TOKEN, "Private words", "42"]) expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
});

test("without a usable token nothing is sent or claimed, so the same reply goes out once there is one", async () => {
  await db().query("UPDATE settings SET value = 'garbage'");
  await sendReply("k", "42", "Paired");
  await db().query("DELETE FROM settings");
  await sendReply("k", "42", "Paired");
  expect(errors.mock.calls).toEqual([["reply_without_token", "setting_unreadable"], ["reply_without_token", "instagram_token_missing"]]);
  expect(network).not.toHaveBeenCalled();
  expect(await outcome("k")).toBeUndefined();
  await saveToken(TOKEN, null);
  await sendReply("k", "42", "Paired");
  expect(await outcome("k")).toBe("sent");
});

test("a database blip while reading the token throws and claims nothing, so a second try sends it", async () => {
  await db().query("ALTER TABLE settings RENAME TO hidden");
  await expect(sendReply("k", "42", "Saved")).rejects.toThrow().finally(() => db().query("ALTER TABLE hidden RENAME TO settings"));
  await sendReply("k", "42", "Saved");
  expect(network).toHaveBeenCalledTimes(1);
  expect(await outcome("k")).toBe("sent");
});

test("a 429 means nothing was sent: it throws a retryable failure, and the next try sends it once", async () => {
  network.mockImplementationOnce(async () => new Response(TOKEN, { status: 429 }));
  await expect(sendReply("k", "42", "Saved")).rejects.toMatchObject({ message: "meta_http_429", retry: "wait" });
  await sendReply("k", "42", "Saved");
  await sendReply("k", "42", "Saved");
  expect(network).toHaveBeenCalledTimes(2);
  expect(await outcome("k")).toBe("sent");
});

test("a sent reply whose outcome cannot be stored is not an error, and is not sent again", async () => {
  await db().query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'no'; END $$;
    CREATE TRIGGER refuse BEFORE UPDATE ON replies FOR EACH ROW EXECUTE FUNCTION refuse()`);
  await sendReply("k", "42", "Saved").finally(() => db().query("DROP FUNCTION refuse CASCADE"));
  await sendReply("k", "42", "Saved");
  expect(network).toHaveBeenCalledTimes(1);
  expect(errors.mock.calls).toEqual([["reply_outcome_not_recorded"]]);
});

test("text is cut to 1000 bytes with every character whole", async () => {
  await fc.assert(fc.property(fc.string({ unit: "binary", maxLength: 1500 }), fc.integer({ min: 0, max: 1000 }), (text, limit) => {
    const cut = trimToBytes(text, limit);
    const size = Buffer.byteLength(cut);
    expect(size).toBeLessThanOrEqual(limit);
    expect(cut.isWellFormed()).toBe(true);
    expect(text.toWellFormed().startsWith(cut)).toBe(true);
    if (cut !== text.toWellFormed()) expect(size).toBeGreaterThan(limit - 4);
  }));
  expect(trimToBytes("🎬".repeat(300), 1000)).toBe("🎬".repeat(250));
});
