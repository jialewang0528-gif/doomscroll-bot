import { createHmac, randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GEMINI_MODEL } from "../src/analyze/gemini.ts";
import { parseConfig } from "../src/config.ts";
import { db } from "../src/db.ts";
import { deleteVideo, loadVideo, saveVideo } from "../src/media/store.ts";
import { accountName, canReadMessages, isSubscribed, RUN, runScript, savedToken, Stop, tokenExpiry, webhookAddress, type Say } from "./common.ts";
import { notYetApplied } from "./migrate.ts";
import { KEY_FILE } from "./new-secrets.ts";

type Env = Record<string, string | undefined>;
type Check = { name: string; needs: string[]; run: () => Promise<string> };
const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;

const SECRETS_SCRIPT = "Run: node scripts/new-secrets.ts";
const WHERE: Record<string, string> = {
  DATABASE_URL: "Neon > Connect, with connection pooling on.",
  APP_URL: "Your app's own address, like https://my-bot.vercel.app, with nothing after it.",
  META_APP_ID: "App Dashboard > App settings > Basic > App ID.",
  META_APP_SECRET: "App Dashboard > App settings > Basic > App secret.",
  IG_ACCOUNT_ID: `Run this and it tells you the number: ${RUN}save-token.ts`,
  GEMINI_API_KEY: "Google AI Studio > API keys.",
  GITHUB_TOKEN: "It is optional, so you can leave it empty.",
  DAILY_ITEM_CAP: "Use a whole number from 1 to 1000, or leave it empty.",
};

/** Never follows a redirect: whatever is sent is only for this address. Null means there was no answer. */
const send = (url: URL, init: RequestInit = {}) =>
  fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(15_000) }).catch(() => null);

function badSettings(env: Env): string[] {
  const bad = [
    ...(/^\d+$/.test(env.META_APP_ID ?? "") ? [] : ["META_APP_ID"]),
    ...(/^https:\/\/[a-z0-9.-]+$/.test(env.APP_URL ?? "") ? [] : ["APP_URL"]),
  ];
  try {
    parseConfig(env);
  } catch (error) {
    bad.push(...(error as Error).message.replace("Missing or invalid settings: ", "").split(", "));
  }
  return bad.sort();
}

async function database(): Promise<string> {
  const waiting = await notYetApplied(db(), new URL("../migrations/", import.meta.url));
  if (waiting.length > 0) throw new Stop(`its tables are not up to date. Run: ${RUN}migrate.ts`);
  return "connected and up to date";
}

async function storage(): Promise<string> {
  const path = `setup-check/${randomBytes(8).toString("hex")}`;
  try {
    await saveVideo(path, { bytes: Buffer.from([1, 2, 3]), type: "image/png" });
    await loadVideo(path);
    await deleteVideo(path);
    return "a test file was saved, read and deleted";
  } catch {
    throw new Stop("could not save a test file. In Vercel, connect a private Blob store to this project for all environments, then run: vercel env pull .env.local");
  }
}

/** Asking about a model is free. */
async function gemini(): Promise<string> {
  const url = new URL(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`);
  const status = (await send(url, { headers: { "x-goog-api-key": process.env.GEMINI_API_KEY! } }))?.status ?? 0;
  if ([400, 401, 403].includes(status)) throw new Stop("Google refused GEMINI_API_KEY. Make a new key in Google AI Studio > API keys, and put it in .env.local and in your host's settings.");
  if (status === 404) throw new Stop(`Google no longer offers ${GEMINI_MODEL}. Update the bot: SETUP.md, "Update to a newer version".`);
  if (status !== 200) throw new Stop("Google did not answer. Try again in a few minutes.");
  return `works with ${GEMINI_MODEL}. If your Google project is on the free tier, it has no Google Search, so tools are only looked for on GitHub, by name. A key does not show its tier: see Projects in Google AI Studio.`;
}

async function token(): Promise<string> {
  const expiresAt = await tokenExpiry(await savedToken());
  if (!expiresAt) return "works and does not expire";
  const date = expiresAt.toISOString().slice(0, 10);
  if (expiresAt.getTime() - Date.now() < TWO_WEEKS_MS) throw new Stop(`expires on ${date}. Generate a new one, then run: ${RUN}save-token.ts`);
  return `works until ${date}`;
}

async function messageAccess(): Promise<string> {
  if (await canReadMessages(await savedToken())) return "on";
  throw new Stop('off. In the Instagram app, signed in as the bot: Settings > Messages and story replies > Message controls > Connected tools > turn on "Allow access to messages".');
}

const REPLACE = 'Then replace the secrets it may have seen: SETUP.md, "If a wrong address was ever registered".';
const PROOFS = 16;

/**
 * Stops unless the server knows the app secret. It gets requests signed rightly or wrongly at random, and only our app
 * can tell which is which. The signatures give nothing away, and the bot ignores what they are on.
 */
async function proveOurs(url: URL): Promise<void> {
  const rounds = await Promise.all(Array.from({ length: PROOFS }, async () => {
    const right = randomInt(2) === 1;
    const body = JSON.stringify({ object: "setup_check", nonce: randomBytes(16).toString("hex") });
    const signature = createHmac("sha256", right ? process.env.META_APP_SECRET! : randomBytes(32)).update(body).digest("hex");
    const answer = await send(url, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature}` } });
    return { right, status: answer?.status };
  }));
  if (rounds.some(({ status }) => status !== 200 && status !== 401)) throw new Stop(`${url.host} did not answer as the bot does. Deploy it, then run this again.`);
  if (rounds.every(({ right, status }) => right === (status === 200))) return;
  if (rounds.every(({ status }) => status === 401)) {
    throw new Stop(`${url.host} refuses your META_APP_SECRET. If that is your address, copy the value from .env.local to it and deploy again. If it is not, correct APP_URL and the address in Configure webhooks. ${REPLACE}`);
  }
  throw new Stop(`${url.host} is not your bot's server. Correct APP_URL and the address in Configure webhooks. ${REPLACE}`);
}

/** Nothing is sent until the address is the one you wrote down, and nothing secret until the server has proved itself. */
async function webhook(): Promise<string> {
  const ours = new URL("/api/instagram", process.env.APP_URL);
  const registered = await webhookAddress();
  if (!registered) throw new Stop(`not set up. In the App Dashboard, open Configure webhooks: enter ${ours.href} and META_VERIFY_TOKEN, and subscribe to messages.`);
  if (registered !== ours.href) {
    throw new Stop(`Meta sends your messages to ${registered}, but APP_URL says ${ours.href}. Correct whichever is wrong. If it is the one at Meta, change it in Configure webhooks. ${REPLACE}`);
  }
  await proveOurs(ours);
  const question = new URL(ours);
  question.search = new URLSearchParams({ "hub.mode": "subscribe", "hub.challenge": "12345", "hub.verify_token": process.env.META_VERIFY_TOKEN! }).toString();
  if (await (await send(question))?.text() !== "12345") throw new Stop(`${ours.host} has a different META_VERIFY_TOKEN than .env.local. Copy it there and deploy again.`);
  return `Meta sends messages to ${ours.host}, and it is your bot`;
}

async function subscription(): Promise<string> {
  if (await isSubscribed(await savedToken())) return "on for messages";
  throw new Stop(`off. Run: ${RUN}subscribe.ts`);
}

/** Only runs after the webhook check, which proves that this address is ours. */
async function connector(key: string | null): Promise<string> {
  if (!key) return `not tested, because ${KEY_FILE} is not here`;
  const url = new URL("/api/mcp", process.env.APP_URL);
  const answer = await send(url, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  });
  if (answer?.status !== 200) throw new Stop("the deployed app refused your key. Check that MCP_KEY_SHA256 there is the same as in .env.local, then deploy again.");
  return `ready at ${url.href}`;
}

async function owner(): Promise<string> {
  if ((await db().query("SELECT 1 FROM owner")).rowCount) return "paired";
  throw new Stop("not paired. From your own Instagram account, send the bot the PAIRING_CODE from .env.local as a message.");
}

/** One line per part. Returns whether every part is ready. */
export async function checkSetup(say: Say, env: Env, key: string | null): Promise<boolean> {
  const bad = badSettings(env);
  for (const name of bad) say(`FIX   Settings: ${name} is missing or not valid. ${WHERE[name] ?? SECRETS_SCRIPT}`);
  if (bad.length === 0) say("OK    Settings: all there");
  const failed = new Set(bad.length > 0 ? ["Settings"] : []);
  const checks: Check[] = [
    { name: "Database", needs: [], run: database },
    { name: "Video storage", needs: [], run: storage },
    { name: "Gemini key", needs: [], run: gemini },
    { name: "Instagram token", needs: ["Database"], run: token },
    { name: "Instagram account", needs: ["Instagram token"], run: async () => `${await accountName(await savedToken())}, matches IG_ACCOUNT_ID` },
    { name: "Access to messages", needs: ["Instagram account"], run: messageAccess },
    { name: "Webhook address", needs: [], run: webhook },
    { name: "Webhook subscription", needs: ["Instagram account"], run: subscription },
    { name: "Claude connector", needs: ["Webhook address"], run: () => connector(key) },
    { name: "Your account", needs: ["Database"], run: owner },
  ];
  for (const { name, needs, run } of checks) {
    const blocker = ["Settings", ...needs].find((need) => failed.has(need));
    if (blocker) {
      failed.add(name);
      say(`WAIT  ${name}: fix ${blocker} first.`);
      continue;
    }
    try {
      say(`OK    ${name}: ${await run()}`);
    } catch (error) {
      failed.add(name);
      say(`FIX   ${name}: ${error instanceof Stop ? error.message : "could not be checked. Check the address in DATABASE_URL and your connection, then try again."}`);
    }
  }
  return failed.size === 0;
}

if (import.meta.main) {
  await runScript(async () => {
    const good = await checkSetup(console.log, process.env, (await readFile(KEY_FILE, "utf8").catch(() => "")).trim() || null);
    console.log(good
      ? "\nEverything that can be checked from here is ready. Send the bot a reel."
      : `\nFix the first FIX line, then run this again: ${RUN}check-setup.ts`);
    return good;
  });
}
