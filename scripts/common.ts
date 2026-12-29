import { createHmac } from "node:crypto";
import { config } from "../src/config.ts";
import { db } from "../src/db.ts";
import { readToken } from "../src/instagram/token.ts";

/** An error whose message is written for the person at the terminal and is safe to print. */
export class Stop extends Error {}

export type Say = (line: string) => void;
export const RUN = "node --env-file=.env.local scripts/";
const PERMISSIONS = ["instagram_basic", "instagram_manage_messages"];

type Answer = { ok: true; body: Record<string, unknown> } | { ok: false; code: string };

/**
 * One call to Meta. Its error texts are never passed on, because they can repeat the token. The proof shows that the
 * caller also holds the app secret.
 */
export async function askMeta(path: string, token: string, params: Record<string, string> = {}, post?: Record<string, string>): Promise<Answer> {
  const url = new URL(`https://graph.facebook.com/v27.0/${path}`);
  const proof = createHmac("sha256", process.env.META_APP_SECRET ?? "").update(token).digest("hex");
  url.search = new URLSearchParams({ ...params, appsecret_proof: proof }).toString();
  const response = await fetch(url, {
    method: post ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, ...(post ? { body: new URLSearchParams(post) } : {}),
    redirect: "error", signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response || response.status >= 500) throw new Stop("Could not reach Meta. Check your connection and try again.");
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.ok) return { ok: true, body };
  const code = (body.error as { code?: unknown } | undefined)?.code;
  return { ok: false, code: String(typeof code === "number" ? code : response.status) };
}

const listOf = (body: Record<string, unknown>) => (Array.isArray(body.data) ? body.data : []) as Record<string, unknown>[];
/** Meta lists webhook fields as names in one place and as objects in another. */
const fieldsOf = (value: unknown) => (Array.isArray(value) ? value : []).map((field: unknown) => (typeof field === "string" ? field : (field as { name?: unknown }).name));

/** Only the app itself, not a user token, may ask about tokens and webhooks. */
async function askAsApp(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const answer = await askMeta(path, `${process.env.META_APP_ID}|${process.env.META_APP_SECRET}`, params);
  if (answer.ok) return answer.body;
  throw new Stop(`Meta refused META_APP_ID and META_APP_SECRET (error ${answer.code}). Copy both again from App settings > Basic.`);
}

/** Stops unless the token works, is from this app, and may do what the bot needs. Null means it does not expire. */
export async function tokenExpiry(token: string): Promise<Date | null> {
  const { data } = await askAsApp("debug_token", { input_token: token }) as { data?: { is_valid?: unknown; app_id?: unknown; scopes?: unknown; expires_at?: unknown } };
  if (!data?.is_valid) throw new Stop("Meta says this token does not work. Generate a new one in the App Dashboard and run this again.");
  if (String(data.app_id) !== process.env.META_APP_ID) throw new Stop("This token belongs to a different Meta app than META_APP_ID. Generate it in the app you are setting up.");
  const missing = PERMISSIONS.filter((name) => !fieldsOf(data.scopes).includes(name));
  if (missing.length > 0) throw new Stop(`This token is missing ${missing.join(" and ")}. Add it to the app's configuration, then generate a new token.`);
  return typeof data.expires_at === "number" && data.expires_at > 0 ? new Date(data.expires_at * 1000) : null;
}

/** Stops unless IG_ACCOUNT_ID is an account this token can use, and says which ones are. */
export async function accountName(token: string): Promise<string> {
  const answer = await askMeta("me/assigned_instagram_accounts", token, { fields: "id,username" });
  if (!answer.ok) throw new Stop(`Meta refused to list this token's accounts (error ${answer.code}). Generate a new token and try again.`);
  const accounts = listOf(answer.body);
  if (accounts.length === 0) throw new Stop("This token reaches no Instagram account. Generate it again and pick the bot's account when Meta asks.");
  const ours = accounts.find(({ id }) => id === process.env.IG_ACCOUNT_ID);
  if (ours) return `@${ours.username}`;
  const choices = accounts.map(({ id, username }) => `@${username} = ${id}`).join(", ");
  if (!process.env.IG_ACCOUNT_ID) throw new Stop(`IG_ACCOUNT_ID is not set yet. This token can use: ${choices}. Add that number to .env.local as IG_ACCOUNT_ID, then run this again.`);
  throw new Stop(`IG_ACCOUNT_ID does not match this token. It can use: ${choices}. Put the right number in IG_ACCOUNT_ID, in .env.local and in your host's settings, then run this again.`);
}

export async function canReadMessages(token: string): Promise<boolean> {
  return (await askMeta(`${process.env.IG_ACCOUNT_ID}/conversations`, token, { platform: "instagram", fields: "id", limit: "1" })).ok;
}

export async function subscribeToMessages(token: string): Promise<void> {
  const answer = await askMeta(`${process.env.IG_ACCOUNT_ID}/subscribed_apps`, token, {}, { subscribed_fields: "messages" });
  if (!answer.ok) throw new Stop(`Meta refused (error ${answer.code}). Check that the token has instagram_manage_messages, then try again.`);
}

export async function isSubscribed(token: string): Promise<boolean> {
  const answer = await askMeta(`${process.env.IG_ACCOUNT_ID}/subscribed_apps`, token);
  return answer.ok && listOf(answer.body).some(({ id, subscribed_fields }) => id === process.env.META_APP_ID && fieldsOf(subscribed_fields).includes("messages"));
}

/** Where Meta sends this app's Instagram messages, if that is set up. */
export async function webhookAddress(): Promise<string | null> {
  const hook = listOf(await askAsApp(`${process.env.META_APP_ID}/subscriptions`)).find(({ object }) => object === "instagram");
  return hook?.active && fieldsOf(hook.fields).includes("messages") ? String(hook.callback_url) : null;
}

export async function savedToken(): Promise<string> {
  const token = await readToken().catch((error: Error) => {
    if (error.message !== "setting_unreadable") throw error;
    throw new Stop(`The saved token was locked with a different TOKEN_ENCRYPTION_KEY. Save it again: ${RUN}save-token.ts`);
  });
  if (!token) throw new Stop(`No Instagram token is saved. Run: ${RUN}save-token.ts`);
  return token;
}

/** Reads one secret from the keyboard without showing it, or from a pipe. */
export async function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin, write: (text: string) => void = (text) => process.stderr.write(text)): Promise<string> {
  input.setEncoding("utf8");
  if (!input.isTTY) return (await input.toArray()).join("").trim();
  write(prompt);
  input.setRawMode(true);
  input.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let typed = "";
      input.on("data", (chunk: string) => {
        // Some terminals wrap pasted text in these two marks.
        for (const key of chunk.replace(/\x1b\[20[01]~/g, "")) {
          if (key === "\r" || key === "\n") return resolve(typed.trim());
          if (key === "\x03") return reject(new Stop("Stopped."));
          typed = key === "\x7f" ? typed.slice(0, -1) : typed + key;
        }
      });
    });
  } finally {
    input.removeAllListeners("data");
    input.setRawMode(false);
    input.pause();
    write("\n");
  }
}

/** Runs a script's work, prints only messages that were written to be printed, and lets the process end. */
export async function runScript(work: () => Promise<boolean | void>): Promise<void> {
  try {
    if (await work() === false) process.exitCode = 1;
  } catch (error) {
    const known = error instanceof Stop || (error instanceof Error && error.message.startsWith("Missing or invalid settings: "));
    console.error(known ? (error as Error).message : "Could not finish. Check that DATABASE_URL is right, that scripts/migrate.ts has run, and that you are online. Then try again.");
    process.exitCode = 1;
  } finally {
    if (process.env.DATABASE_URL && !missingSettings()) await db().end();
  }
}

function missingSettings(): boolean {
  try {
    config();
    return false;
  } catch {
    return true;
  }
}
