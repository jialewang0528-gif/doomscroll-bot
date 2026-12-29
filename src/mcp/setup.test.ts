import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { inspect, promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { checkSetup } from "../../scripts/check-setup.ts";
import { readSecret } from "../../scripts/common.ts";
import { checkAndSaveToken } from "../../scripts/save-token.ts";
import { subscribe } from "../../scripts/subscribe.ts";
import { config, parseConfig } from "../config.ts";
import { db } from "../db.ts";
import { readToken, saveToken } from "../instagram/token.ts";

vi.setConfig({ testTimeout: 30_000 });

const blobs = vi.hoisted(() => ({ broken: false, saved: new Map<string, Uint8Array>() }));
vi.mock("@vercel/blob", () => ({
  BlobNotFoundError: class extends Error {},
  put: async (path: string, bytes: Uint8Array) => { if (blobs.broken) throw new Error("no store"); blobs.saved.set(path, bytes); },
  get: async (path: string) => ({ statusCode: 200, stream: new Response(blobs.saved.get(path)! as BodyInit).body, blob: { contentType: "image/png" } }),
  del: async (path: string) => { blobs.saved.delete(path); },
}));

const TOKEN = `EAA${randomBytes(40).toString("hex")}`;
const APP = "990000000000001";
const ACCOUNT = config().IG_ACCOUNT_ID;
const HOOK = "https://bot.example/api/instagram";

/** Meta as it answers when everything is set up. Each test breaks one thing. */
function goodMeta() {
  return {
    debug: { app_id: APP, is_valid: true, expires_at: 0, scopes: ["instagram_basic", "instagram_manage_messages"] } as Record<string, unknown>,
    accounts: [{ id: ACCOUNT, username: "my_bot" }] as unknown[],
    hooks: [{ object: "instagram", callback_url: HOOK, active: true, fields: [{ name: "messages", version: "v27.0" }] }] as unknown[],
    subscribed: [{ id: APP, subscribed_fields: ["messages"] }] as unknown[],
    fail: {} as Record<string, { status: number; body: unknown }>,
    verifyToken: config().META_VERIFY_TOKEN,
    mcpStatus: 200,
    down: false,
  };
}
let meta = goodMeta();
let requests: { url: URL; method: string; headers: Headers; body: string; redirect: string | undefined; timed: boolean }[] = [];
const CLAUDE_KEY = "k".repeat(43);
let lines: string[] = [];
const say = (line: string) => { lines.push(line); };

beforeEach(async () => {
  meta = goodMeta();
  requests = [];
  lines = [];
  blobs.broken = false;
  vi.stubEnv("META_APP_ID", APP);
  vi.stubEnv("META_APP_SECRET", config().META_APP_SECRET);
  vi.stubEnv("IG_ACCOUNT_ID", ACCOUNT);
  await db().query("TRUNCATE settings, owner");
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    requests.push({ url, method: init.method ?? "GET", headers: new Headers(init.headers), body: String(init.body ?? ""), redirect: init.redirect, timed: init.signal instanceof AbortSignal });
    if (meta.down) throw new TypeError(`fetch failed ${TOKEN}`);
    if (url.host === "bot.example") {
      if (url.pathname === "/api/mcp") {
        const asked = init.method === "POST" && new Headers(init.headers).get("authorization") === `Bearer ${CLAUDE_KEY}` && String(init.body).includes("tools/list");
        return new Response(null, { status: asked ? meta.mcpStatus : 401 });
      }
      return url.searchParams.get("hub.verify_token") === meta.verifyToken ? new Response(url.searchParams.get("hub.challenge")) : new Response(null, { status: 403 });
    }
    const path = url.pathname.replace(/^\/v[\d.]+\//, "");
    const broken = meta.fail[path];
    if (broken) return Response.json(broken.body, { status: broken.status });
    if (path === "debug_token") return Response.json({ data: meta.debug });
    if (path === "me/assigned_instagram_accounts") return Response.json({ data: meta.accounts });
    if (path === `${APP}/subscriptions`) return Response.json({ data: meta.hooks });
    if (path === `${ACCOUNT}/subscribed_apps`) return Response.json(init.method === "POST" ? { success: true } : { data: meta.subscribed });
    if (path === `${ACCOUNT}/conversations`) return Response.json({ data: [] });
    return new Response(null, { status: 404 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const errorOf = async (work: Promise<unknown>) => work.then(() => "it worked", (error: Error) => {
  // The whole error, because an uncaught one is printed whole.
  expect(inspect(error, { depth: 9 })).not.toContain(TOKEN);
  return error.message;
});
const metaError = (code: number, message: string) => ({ status: 400, body: { error: { code, message, type: "OAuthException" } } });

test("save-token checks the token with Meta, then saves it with its expiry", async () => {
  await checkAndSaveToken(TOKEN, say);
  expect(await readToken()).toBe(TOKEN);
  expect(lines).toEqual(["Saved. This token is for @my_bot and does not expire."]);
  meta.debug.expires_at = Date.UTC(2027, 1, 20) / 1000;
  await checkAndSaveToken(TOKEN, say);
  expect((await db().query("SELECT expires_at FROM settings")).rows).toEqual([{ expires_at: new Date("2027-02-20") }]);
  expect(lines[1]).toBe("Saved. This token is for @my_bot and expires on 2027-02-20. Make and save a new one before then.");
});

test.each<[string, () => void, string]>([
  ["invalid", () => { meta.debug = { is_valid: false }; }, "Meta says this token does not work. Generate a new one in the App Dashboard and run this again."],
  ["from another app", () => { meta.debug.app_id = "1"; }, "This token belongs to a different Meta app than META_APP_ID. Generate it in the app you are setting up."],
  ["missing a permission", () => { meta.debug.scopes = ["instagram_basic"]; }, "This token is missing instagram_manage_messages. Add it to the app's configuration, then generate a new token."],
  ["for another account", () => { meta.accounts = [{ id: "5", username: "other" }]; }, "IG_ACCOUNT_ID does not match this token. It can use: @other = 5. Put the right number in IG_ACCOUNT_ID, in .env.local and in your host's settings, then run this again."],
  ["with no account", () => { meta.accounts = []; }, "This token reaches no Instagram account. Generate it again and pick the bot's account when Meta asks."],
  ["with wrong app settings", () => { meta.fail.debug_token = metaError(190, `Malformed access token ${TOKEN}`); }, "Meta refused META_APP_ID and META_APP_SECRET (error 190). Copy both again from App settings > Basic."],
  ["when Meta is down", () => { meta.down = true; }, "Could not reach Meta. Check your connection and try again."],
])("save-token saves nothing for a token %s", async (_name, breakIt, message) => {
  await saveToken("the-old-token", null);
  breakIt();
  expect(await errorOf(checkAndSaveToken(TOKEN, say))).toBe(`Nothing was saved. ${message}`);
  expect(await readToken()).toBe("the-old-token");
  expect(lines).toEqual([]);
});

test("save-token works before IG_ACCOUNT_ID is known, and says what it is", async () => {
  vi.stubEnv("IG_ACCOUNT_ID", "");
  expect(await errorOf(checkAndSaveToken(TOKEN, say))).toBe(`Nothing was saved. IG_ACCOUNT_ID is not set yet. This token can use: @my_bot = ${ACCOUNT}. Add that number to .env.local as IG_ACCOUNT_ID, then run this again.`);
});

test.each(["", "short", "two words that are long enough", "x".repeat(30) + "\u00e9"])("save-token refuses %j without asking Meta", async (text) => {
  expect(await errorOf(checkAndSaveToken(text, say))).toBe("Nothing was saved. That is not a whole token. Copy all of it and run this again.");
  expect(requests).toEqual([]);
});

test("the prompt never shows what is typed, and a pipe works too", async () => {
  const keyboard = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  let screen = "";
  const typed = readSecret("Token: ", keyboard as unknown as NodeJS.ReadStream, (text) => { screen += text; });
  keyboard.write("\u001b[200~abX\u007fc");
  keyboard.write("d\u001b[201~\r");
  expect(await typed).toBe("abcd");
  expect(screen).toBe("Token: \n");
  expect(keyboard.setRawMode.mock.calls).toEqual([[true], [false]]);
  // Otherwise the script would wait at the keyboard forever after it is done.
  expect([keyboard.listenerCount("data"), keyboard.isPaused()]).toEqual([0, true]);

  const stopped = readSecret("Token: ", keyboard as unknown as NodeJS.ReadStream, () => {});
  keyboard.write("abc\u0003");
  expect(await errorOf(stopped)).toBe("Stopped.");

  const pipe = new PassThrough();
  pipe.end(" piped-token\n");
  expect(await readSecret("Token: ", pipe as unknown as NodeJS.ReadStream, () => {})).toBe("piped-token");
});

test("subscribe shows which account it is, then subscribes it to messages only", async () => {
  await saveToken(TOKEN, null);
  await subscribe(say);
  expect(lines).toEqual([`Account: @my_bot, id ${ACCOUNT} (matches IG_ACCOUNT_ID)`, "Subscribed to messages. Next: node --env-file=.env.local scripts/check-setup.ts"]);
  const post = requests.find(({ method }) => method === "POST")!;
  expect([post.url.pathname, post.body]).toEqual([`/v27.0/${ACCOUNT}/subscribed_apps`, "subscribed_fields=messages"]);
});

test("subscribe changes nothing without a token, or for the wrong account", async () => {
  expect(await errorOf(subscribe(say))).toBe("No Instagram token is saved. Run: node --env-file=.env.local scripts/save-token.ts");
  await saveToken(TOKEN, null);
  meta.accounts = [{ id: "5", username: "other" }];
  expect(await errorOf(subscribe(say))).toContain("It can use: @other = 5");
  meta.accounts = goodMeta().accounts;
  meta.fail[`${ACCOUNT}/subscribed_apps`] = metaError(10, "x");
  expect(await errorOf(subscribe(say))).toBe("Meta refused (error 10). Check that the token has instagram_manage_messages, then try again.");
  expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
});

const ROOT = join(import.meta.dirname, "../..");
const terminal = (script: string, args: string[], env: Record<string, string>) =>
  promisify(execFile)(process.execPath, [join(ROOT, "scripts", script), ...args], { env: { ...process.env, META_APP_ID: APP, ...env } })
    .then(({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }), (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, output: error.stdout + error.stderr }));

test("in the terminal, a token typed after the command is refused and not repeated", async () => {
  const { code, output } = await terminal("save-token.ts", [TOKEN], {});
  expect([code, output]).toEqual([1, expect.stringMatching(/^Do not type the token after the command: .*Generate a new one/)]);
  expect(output).not.toContain(TOKEN);
});

test("in the terminal, a missing setting is named, and an unreachable database says what to check", async () => {
  expect(await terminal("subscribe.ts", [], { GEMINI_API_KEY: "" })).toEqual({ code: 1, output: "Missing or invalid settings: GEMINI_API_KEY\n" });
  const { code, output } = await terminal("subscribe.ts", [], { DATABASE_URL: "postgres://u:hunter2@127.0.0.1:1/x" });
  expect([code, output]).toEqual([1, "Could not finish. Check that DATABASE_URL is right, that scripts/migrate.ts has run, and that you are online. Then try again.\n"]);
});

test("in the terminal, check-setup ends with what to do next and fails until all is ready", async () => {
  const { code, output } = await terminal("check-setup.ts", [], { CRON_SECRET: "" });
  expect(code).toBe(1);
  expect(output).toMatch(/^FIX   Settings: CRON_SECRET .*\n[\s\S]*\nFix the first FIX line, then run this again: node --env-file=\.env\.local scripts\/check-setup\.ts\n$/);
});

test("SETUP.md names real scripts and exactly the settings the server needs", async () => {
  const guide = await readFile(join(ROOT, "SETUP.md"), "utf8");
  const scripts = await readdir(join(ROOT, "scripts"));
  for (const [, name] of guide.matchAll(/scripts\/([\w-]+\.ts)/g)) expect(scripts).toContain(name);
  const listed = /with the values from `\.env\.local`:\n\n(.*)/.exec(guide)![1]!.match(/\w+/g)!;
  const needed = (() => { try { parseConfig({}); return ""; } catch (error) { return (error as Error).message; } })().split(": ")[1]!.split(", ");
  expect([...listed, "DATABASE_URL"].sort()).toEqual(needed.sort());
  expect(guide).toContain(`Add these ${{ 7: "seven", 8: "eight", 9: "nine" }[listed.length]} for`);
});

async function ready() {
  await saveToken(TOKEN, null);
  await db().query("INSERT INTO owner (sender_id) VALUES ('123456')");
  await db().query("CREATE TABLE IF NOT EXISTS schema_migrations (name text, checksum text, applied_at timestamptz DEFAULT now())");
  const { readMigrations } = await import("../../scripts/migrate.ts");
  await db().query("TRUNCATE schema_migrations");
  for (const { name, checksum } of await readMigrations(new URL("../../migrations/", import.meta.url))) {
    await db().query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
  }
}
const NAMES = ["Settings", "Database", "Video storage", "Instagram token", "Instagram account", "Access to messages", "Webhook address", "Webhook subscription", "Claude connector", "Your account"];
const run = async (key: string | null = CLAUDE_KEY) => ({ good: await checkSetup(say, process.env, key), lines });

test("check-setup says every part is ready, one line each", async () => {
  await ready();
  const { good } = await run();
  expect(lines.map((line) => line.slice(0, 5).trim())).toEqual(NAMES.map(() => "OK"));
  expect(lines.map((line) => line.slice(6).split(":")[0])).toEqual(NAMES);
  expect(good).toBe(true);
  expect(blobs.saved.size).toBe(0);
});

test.each<[string, string, () => unknown, string]>([
  ["Database", "a migration still to run", () => db().query("DELETE FROM schema_migrations WHERE name = (SELECT max(name) FROM schema_migrations)"), "node --env-file=.env.local scripts/migrate.ts"],
  ["Database", "an edited migration", () => db().query("UPDATE schema_migrations SET checksum = 'x' WHERE name LIKE '001%'"), "001_init.sql was edited after it ran"],
  ["Database", "no migrations at all", () => db().query("DROP TABLE schema_migrations"), "node --env-file=.env.local scripts/migrate.ts"],
  ["Video storage", "no store", () => { blobs.broken = true; }, "vercel env pull .env.local"],
  ["Instagram token", "no token", () => db().query("DELETE FROM settings"), "scripts/save-token.ts"],
  ["Instagram token", "a token saved with another TOKEN_ENCRYPTION_KEY", () => db().query("UPDATE settings SET value = 'AAAA'"), "locked with a different TOKEN_ENCRYPTION_KEY. Save it again: node --env-file=.env.local scripts/save-token.ts"],
  ["Instagram token", "a dead token", () => { meta.debug = { is_valid: false }; }, "Generate a new one"],
  ["Instagram token", "a missing permission", () => { meta.debug.scopes = ["instagram_manage_messages"]; }, "missing instagram_basic"],
  ["Instagram token", "a token about to expire", () => { meta.debug.expires_at = Date.now() / 1000 + 86_400; }, "expires on"],
  ["Instagram account", "the wrong account", () => { meta.accounts = [{ id: "5", username: "other" }]; }, "@other = 5"],
  ["Access to messages", "the setting off", () => { meta.fail[`${ACCOUNT}/conversations`] = metaError(200, "disabled access"); }, "Allow access to messages"],
  ["Webhook address", "no webhook", () => { meta.hooks = []; }, "Configure webhooks"],
  ["Webhook address", "messages not ticked", () => { meta.hooks = [{ object: "instagram", callback_url: HOOK, active: true, fields: ["comments"] }]; }, "messages"],
  ["Webhook address", "the wrong path", () => { meta.hooks = [{ object: "instagram", callback_url: "https://bot.example/", active: true, fields: ["messages"] }]; }, "/api/instagram"],
  ["Webhook address", "a deployed app with another verify token", () => { meta.verifyToken = "other"; }, "META_VERIFY_TOKEN"],
  ["Webhook subscription", "not subscribed", () => { meta.subscribed = []; }, "scripts/subscribe.ts"],
  ["Webhook subscription", "subscribed to something else", () => { meta.subscribed = [{ id: APP, subscribed_fields: ["comments"] }]; }, "scripts/subscribe.ts"],
  ["Claude connector", "a deployed app with another key", () => { meta.mcpStatus = 401; }, "MCP_KEY_SHA256"],
  ["Your account", "nobody paired", () => db().query("DELETE FROM owner"), "PAIRING_CODE"],
])("check-setup, %s: %s is named with the next step", async (name, _what, breakIt, hint) => {
  await ready();
  await breakIt();
  const { good } = await run();
  expect(good).toBe(false);
  expect(lines.map((line) => line.slice(6).split(":")[0])).toEqual(NAMES);
  const failed = lines.filter((line) => line.startsWith("FIX"));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatch(new RegExp(`^FIX   ${name}: `));
  expect(failed[0]).toContain(hint);
});

test("check-setup names every missing setting and waits with the rest", async () => {
  await ready();
  const { good } = await (async () => ({ good: await checkSetup(say, { ...process.env, GEMINI_API_KEY: "", META_APP_ID: " ", CRON_SECRET: "short" }, null) }))();
  expect(good).toBe(false);
  expect(lines.slice(0, 3)).toEqual([
    "FIX   Settings: CRON_SECRET is missing or not valid. Run: node scripts/new-secrets.ts",
    "FIX   Settings: GEMINI_API_KEY is missing or not valid. Google AI Studio > API keys.",
    "FIX   Settings: META_APP_ID is missing or not valid. App Dashboard > App settings > Basic > App ID.",
  ]);
  expect(lines.slice(3).every((line) => /^WAIT  .*: fix Settings first\.$/.test(line))).toBe(true);
});

test("check-setup says where each setting comes from", async () => {
  await checkSetup(say, { GITHUB_TOKEN: "short", DAILY_ITEM_CAP: "0" }, null);
  expect(lines.filter((line) => line.startsWith("FIX")).map((line) => line.replace(/^FIX {3}Settings: (\w+) is missing or not valid\./, "$1:"))).toEqual([
    "CRON_SECRET: Run: node scripts/new-secrets.ts",
    "DAILY_ITEM_CAP: Use a whole number from 1 to 1000, or leave it empty.",
    "DATABASE_URL: Neon > Connect, with connection pooling on.",
    "GEMINI_API_KEY: Google AI Studio > API keys.",
    "GITHUB_TOKEN: It is optional, so you can leave it empty.",
    "IG_ACCOUNT_ID: Run this and it tells you the number: node --env-file=.env.local scripts/save-token.ts",
    "MCP_KEY_SHA256: Run: node scripts/new-secrets.ts",
    "META_APP_ID: App Dashboard > App settings > Basic > App ID.",
    "META_APP_SECRET: App Dashboard > App settings > Basic > App secret.",
    "META_VERIFY_TOKEN: Run: node scripts/new-secrets.ts",
    "PAIRING_CODE: Run: node scripts/new-secrets.ts",
    "TOKEN_ENCRYPTION_KEY: Run: node scripts/new-secrets.ts",
  ]);
});

test("check-setup says so when Claude's key is not on this computer", async () => {
  await ready();
  await run(null);
  expect(lines).toContain("OK    Claude connector: not tested, because .env.mcp-key.local is not here");
});

test("nothing the scripts print, or put in an address, holds a secret", async () => {
  await ready();
  const secrets = [TOKEN, config().META_APP_SECRET, config().PAIRING_CODE, config().GEMINI_API_KEY, config().CRON_SECRET, config().TOKEN_ENCRYPTION_KEY, CLAUDE_KEY];
  const breaks: (() => void)[] = [() => {}, () => { meta.down = true; }, () => { blobs.broken = true; }, ...["debug_token", "me/assigned_instagram_accounts", `${APP}/subscriptions`, `${ACCOUNT}/subscribed_apps`, `${ACCOUNT}/conversations`]
    .map((path) => () => { meta.fail[path] = metaError(190, `bad token ${secrets.join(" ")}`); })];
  for (const breakIt of breaks) {
    meta = goodMeta();
    blobs.broken = false;
    breakIt();
    await run();
    lines.push(await errorOf(subscribe(say)), await errorOf(checkAndSaveToken(TOKEN, say)));
  }
  for (const secret of [...secrets, config().META_VERIFY_TOKEN]) expect(lines.join("\n")).not.toContain(secret);
  for (const { url } of requests) {
    // Meta only offers these two calls with the value in the address: checking a token, and its own webhook test.
    if (url.pathname.endsWith("/debug_token") || url.host === "bot.example") continue;
    for (const secret of secrets) expect(url.href).not.toContain(secret);
  }
  // No request may follow a redirect with a secret in hand, or wait forever.
  expect(requests.every(({ redirect, timed }) => timed && (redirect === "error" || redirect === "manual"))).toBe(true);
  // A leaked token alone must not be enough, so each call proves we hold the app secret.
  expect(requests.filter(({ url }) => url.host === "graph.facebook.com").every(({ url }) => /^[0-9a-f]{64}$/.test(url.searchParams.get("appsecret_proof")!))).toBe(true);
});
