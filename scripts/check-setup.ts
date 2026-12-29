import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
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
  META_APP_ID: "App Dashboard > App settings > Basic > App ID.",
  META_APP_SECRET: "App Dashboard > App settings > Basic > App secret.",
  IG_ACCOUNT_ID: `Run this and it tells you the number: ${RUN}save-token.ts`,
  GEMINI_API_KEY: "Google AI Studio > API keys.",
  GITHUB_TOKEN: "It is optional, so you can leave it empty.",
  DAILY_ITEM_CAP: "Use a whole number from 1 to 1000, or leave it empty.",
};

function badSettings(env: Env): string[] {
  const bad = /^\d+$/.test(env.META_APP_ID ?? "") ? [] : ["META_APP_ID"];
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

/** The same question Meta asks, so a good answer also proves the deployed app has this verify token. */
async function webhook(): Promise<string> {
  const address = await webhookAddress();
  const set = "In the App Dashboard, open Configure webhooks: enter https://YOUR-APP/api/instagram and META_VERIFY_TOKEN, and subscribe to messages.";
  if (!address) throw new Stop(`not set up. ${set}`);
  const url = URL.parse(address);
  if (url?.protocol !== "https:" || url.pathname !== "/api/instagram") throw new Stop(`the address has to end in /api/instagram. ${set}`);
  url.search = new URLSearchParams({ "hub.mode": "subscribe", "hub.challenge": "12345", "hub.verify_token": process.env.META_VERIFY_TOKEN ?? "" }).toString();
  const answer = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) }).then((response) => response.text(), () => "");
  if (answer !== "12345") throw new Stop(`${url.host} did not answer correctly. Check that it is deployed, and that META_VERIFY_TOKEN there is the same as in .env.local, then deploy again.`);
  return `Meta sends messages to ${url.host}, and it answers`;
}

async function subscription(): Promise<string> {
  if (await isSubscribed(await savedToken())) return "on for messages";
  throw new Stop(`off. Run: ${RUN}subscribe.ts`);
}

async function connector(key: string | null): Promise<string> {
  if (!key) return `not tested, because ${KEY_FILE} is not here`;
  const url = new URL("/api/mcp", (await webhookAddress())!);
  const answer = await fetch(url, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  }).catch(() => null);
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
