import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { decrypt, encrypt, readToken, refreshToken, saveToken } from "./token.ts";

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

async function store(daysLeft: number, daysOld: number) {
  await saveToken(TOKEN, new Date(Date.now() + daysLeft * DAY));
  await db().query("UPDATE settings SET updated_at = now() - $1 * interval '1 day'", [daysOld]);
}
const everything = (error: unknown) => JSON.stringify([String(error), (error as Error).stack, (error as Error).cause ?? null]);

test("a saved token reads back, is encrypted at rest, and never encrypts the same way twice", async () => {
  await store(60, 0);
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

test("refreshes only under 30 days left and at least a day old", async () => {
  for (const [left, old] of [[31, 29], [29, 0.9], [59, 0.5]] as const) {
    await store(left, old);
    expect(await refreshToken()).toBe("not_due");
  }
  expect(network).not.toHaveBeenCalled();

  await store(29, 1.1);
  network.mockResolvedValue(Response.json({ access_token: "new-token", token_type: "bearer", expires_in: 5_184_000 }));
  expect(await refreshToken()).toBe("refreshed");
  const url = new URL(String(network.mock.calls[0]![0]));
  expect(url.origin + url.pathname).toBe("https://graph.instagram.com/refresh_access_token");
  expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
  expect(await readToken()).toBe("new-token");
  expect(await refreshToken()).toBe("not_due");
});

test("no failure can carry the token, and the old token survives it", async () => {
  await store(10, 5);
  const failures: (() => Promise<Response>)[] = [
    () => Promise.reject(new TypeError(`fetch failed: https://graph.instagram.com/?access_token=${TOKEN}`)),
    async () => new Response(`bad token ${TOKEN}`, { status: 400 }),
    async () => new Response(`<html>${TOKEN}`),
    async () => Response.json({ access_token: TOKEN, expires_in: "soon" }),
  ];
  for (const failure of failures) {
    network.mockImplementationOnce(failure);
    const error = await refreshToken().catch((caught: unknown) => caught);
    expect(String(error)).toBe("Error: instagram_token_refresh_failed");
    expect(everything(error)).not.toContain(TOKEN);
    expect(await readToken()).toBe(TOKEN);
  }
});

test("a missing or dead token is named clearly and Meta is not called", async () => {
  await expect(refreshToken()).rejects.toThrow("instagram_token_missing");
  await store(-1, 61);
  await expect(refreshToken()).rejects.toThrow("instagram_token_expired");
  expect(network).not.toHaveBeenCalled();
});

test("a token saved by hand during a refresh is kept", async () => {
  await store(10, 5);
  network.mockImplementation(async () => {
    await saveToken("by-hand", new Date(Date.now() + 60 * DAY));
    return Response.json({ access_token: "from-refresh", expires_in: 5_184_000 });
  });
  await refreshToken();
  expect(await readToken()).toBe("by-hand");
});
