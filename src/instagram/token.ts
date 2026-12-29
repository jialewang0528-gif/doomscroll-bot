import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as z from "zod";
import { config } from "../config.ts";
import { db } from "../db.ts";

const KEY = "instagram_token";
const DAY = 24 * 60 * 60 * 1000;
const Refreshed = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

/** AES-256-GCM. The setting's name is authenticated too, so a value moved to another row will not decrypt. */
export function encrypt(plain: string, name: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), nonce).setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64");
}

export function decrypt(stored: string, name: string): string {
  try {
    const bytes = Buffer.from(stored, "base64");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(name)).setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("setting_unreadable");
  }
}

function encryptionKey(): Buffer {
  return Buffer.from(config().TOKEN_ENCRYPTION_KEY, "hex");
}

export async function saveToken(token: string, expiresAt: Date): Promise<void> {
  await db().query(
    `INSERT INTO settings (key, value, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = now()`,
    [KEY, encrypt(token, KEY), expiresAt],
  );
}

export async function readToken(): Promise<string | null> {
  const { rows } = await db().query<{ value: string }>("SELECT value FROM settings WHERE key = $1", [KEY]);
  return rows[0] ? decrypt(rows[0].value, KEY) : null;
}

/** Meta refreshes a token only when it is at least a day old and still alive. After 60 days it is gone for good. */
export async function refreshToken(): Promise<"refreshed" | "not_due"> {
  const { rows } = await db().query<{ value: string; expires_at: Date | null; updated_at: Date }>(
    "SELECT value, expires_at, updated_at FROM settings WHERE key = $1", [KEY]);
  const stored = rows[0];
  if (!stored) throw new Error("instagram_token_missing");
  const left = (stored.expires_at?.getTime() ?? Date.now()) - Date.now();
  if (stored.expires_at && left <= 0) throw new Error("instagram_token_expired");
  if (left >= 30 * DAY || Date.now() - stored.updated_at.getTime() < DAY) return "not_due";

  const fresh = await requestRefresh(decrypt(stored.value, KEY));
  // Matching the old value keeps a token saved by hand in the meantime.
  await db().query(
    "UPDATE settings SET value = $1, expires_at = $2, updated_at = now() WHERE key = $3 AND value = $4",
    [encrypt(fresh.access_token, KEY), new Date(Date.now() + fresh.expires_in * 1000), KEY, stored.value],
  );
  return "refreshed";
}

/** The token is in the URL, and fetch errors can quote the URL, so the original error is dropped on purpose. */
async function requestRefresh(token: string): Promise<z.infer<typeof Refreshed>> {
  const query = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: token });
  try {
    const response = await fetch(`https://graph.instagram.com/refresh_access_token?${query}`, {
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return Refreshed.parse(await response.json());
  } catch {
    // Falls through to the one safe error below.
  }
  throw new Error("instagram_token_refresh_failed");
}
