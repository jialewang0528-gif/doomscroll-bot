import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { checkToken, decrypt, encrypt, readToken, saveToken } from "./token.ts";

const TOKEN = "IGAA-very-secret-token";
const DAY = 24 * 60 * 60 * 1000;
const network = vi.fn<typeof fetch>();
const logs = (["log", "warn", "error", "info"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

beforeEach(async () => {
  vi.stubGlobal("fetch", network);
  network.mockReset();
  await db().query("DELETE FROM settings");
});
afterEach(() => expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(TOKEN));

const everything = (error: unknown) => JSON.stringify([String(error), (error as Error).stack, (error as Error).cause ?? null]);

test("a saved token reads back, is encrypted at rest, and never encrypts the same way twice", async () => {
  await saveToken(TOKEN, null);
  const { rows } = await db().query("SELECT value FROM settings");
  expect(rows[0].value).not.toContain(TOKEN);
  expect(Buffer.from(rows[0].value, "base64").toString("latin1")).not.toContain(TOKEN);
  expect(await readToken()).toBe(TOKEN);
  expect(encrypt(TOKEN, "a")).not.toBe(encrypt(TOKEN, "a"));
});

test("a changed value, or one moved to another setting, does not decrypt", () => {
  const stored = encrypt(TOKEN, "instagram_token");
  expect(() => decrypt(stored, "other")).toThrow("setting_unreadable");
  for (let at = 0; at < Buffer.from(stored, "base64").length; at++) {
    const bytes = Buffer.from(stored, "base64");
    bytes[at]! ^= 1;
    expect(() => decrypt(bytes.toString("base64"), "instagram_token"), `byte ${at}`).toThrow("setting_unreadable");
  }
  expect(() => decrypt("", "instagram_token")).toThrow("setting_unreadable");
});

test("a working token passes, with or without an expiry, and never appears in the address", async () => {
  network.mockImplementation(async () => Response.json({ id: "17840000000000001" }));
  for (const expiry of [null, new Date(Date.now() + 15 * DAY)]) {
    await saveToken(TOKEN, expiry);
    await checkToken();
  }
  expect(network).toHaveBeenCalledTimes(2);
  expect(String(network.mock.calls[0]![0])).toMatch(/^https:\/\/graph\.facebook\.com\/v27\.0\/17840000000000001\?appsecret_proof=[0-9a-f]{64}$/);
});

test("a token close to its end is reported while it still works", async () => {
  network.mockImplementation(async () => Response.json({}));
  await saveToken(TOKEN, new Date(Date.now() + 13 * DAY));
  await expect(checkToken()).rejects.toThrow("instagram_token_expires_soon");
});

test("each failure has its own name, carries no token, and leaves the stored token alone", async () => {
  await expect(checkToken()).rejects.toThrow("instagram_token_missing");
  await saveToken(TOKEN, null);
  const failures: [string, () => Promise<Response>][] = [
    ["instagram_token_rejected", async () => new Response(`bad token ${TOKEN}`, { status: 400 })],
    ["instagram_token_check_failed", async () => new Response(TOKEN, { status: 503 })],
    ["instagram_token_check_failed", () => Promise.reject(new TypeError(`fetch failed with ${TOKEN}`))],
  ];
  for (const [name, failure] of failures) {
    network.mockImplementationOnce(failure);
    const error = await checkToken().catch((caught: unknown) => caught);
    expect(String(error)).toBe(`Error: ${name}`);
    expect(everything(error)).not.toContain(TOKEN);
  }
  expect(await readToken()).toBe(TOKEN);
});
