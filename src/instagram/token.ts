import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { config } from "../config.ts";
import { db } from "../db.ts";
import { callGraph } from "./graph.ts";

const KEY = "instagram_token";
const WARN_MS = 14 * 24 * 60 * 60 * 1000;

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

/** Pass null when the app's configuration gives tokens that never expire. */
export async function saveToken(token: string, expiresAt: Date | null): Promise<void> {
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

/**
 * Asks Meta whether the token still works. Meta documents no renewal our permissions allow, so this warns instead:
 * a new token has to be made by hand in the App Dashboard. A token with no expiry can still be revoked.
 */
export async function checkToken(): Promise<void> {
  const { rows } = await db().query<{ value: string; expires_at: Date | null }>(
    "SELECT value, expires_at FROM settings WHERE key = $1", [KEY]);
  const stored = rows[0];
  if (!stored) throw new Error("instagram_token_missing");
  const status = await askMeta(decrypt(stored.value, KEY));
  if (status >= 400 && status < 500) throw new Error("instagram_token_rejected");
  if (status !== 200) throw new Error("instagram_token_check_failed");
  if (stored.expires_at && stored.expires_at.getTime() - Date.now() < WARN_MS) throw new Error("instagram_token_expires_soon");
}

/** The original error is dropped on purpose: nothing about this request may reach a log. */
async function askMeta(token: string): Promise<number> {
  return callGraph("", token).then((response) => response.status, () => 0);
}
