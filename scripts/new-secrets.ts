import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";

// Both names match `.env*` in .gitignore, and `.env*.local` is also skipped by the Vercel CLI.
export const ENV_FILE = ".env.local";
export const KEY_FILE = ".env.mcp-key.local";

const CONNECT = `
Next: add the other settings from .env.example to ${ENV_FILE}. SETUP.md says where each one comes from.

After you deploy, connect Claude:
  1. Open https://claude.ai/customize/connectors and choose Add > Add custom connector.
  2. Enter https://YOUR-APP/api/mcp and click Continue.
  3. Under Request headers, add this header:
       Name:   Authorization
       Value:  Bearer KEY     (the word Bearer, one space, then the key from ${KEY_FILE})
     If you see API key instead, enter the key alone and set "Send as" to "Authorization: Bearer".
  4. Click Add.`;

const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const SECRETS: Record<string, () => string> = {
  META_VERIFY_TOKEN: () => random(32),
  // Typed or pasted into a DM once, so it is shorter and has no symbols.
  PAIRING_CODE: () => randomBytes(12).toString("hex"),
  TOKEN_ENCRYPTION_KEY: () => randomBytes(32).toString("hex"),
  CRON_SECRET: () => random(32),
};

async function readIfPresent(path: string): Promise<string> {
  return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

/** Written beside the real file and moved into place, so a crash can never leave half a secret behind. */
async function replaceFile(path: string, text: string): Promise<void> {
  await writeFile(`${path}.tmp`, text, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** The key file is saved before its hash, so after a crash in between the next run picks up the same key. */
async function mcpKeyHash(path: string): Promise<string> {
  const key = (await readIfPresent(path)).trim() || random(32);
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error(`${KEY_FILE} does not hold a key from this script. Delete it and run this again.`);
  await replaceFile(path, `${key}\n`);
  return createHash("sha256").update(key).digest("hex");
}

/** Fills in what is missing in the folder's .env.local. Returns names only, never values. */
export async function addMissingSecrets(folder: string): Promise<{ added: string[]; kept: string[] }> {
  const envPath = join(folder, ENV_FILE);
  const text = await readIfPresent(envPath);
  const existing = parseEnv(text);
  const missing = (name: string) => !existing[name];

  const lines = Object.entries(SECRETS).filter(([name]) => missing(name)).map(([name, make]) => [name, make()] as const);
  if (missing("MCP_KEY_SHA256")) lines.push(["MCP_KEY_SHA256", await mcpKeyHash(join(folder, KEY_FILE))]);

  const start = text === "" || text.endsWith("\n") ? "" : "\n";
  await replaceFile(envPath, text + start + lines.map(([name, value]) => `${name}=${value}\n`).join(""));
  const added = lines.map(([name]) => name);
  return { added, kept: [...Object.keys(SECRETS), "MCP_KEY_SHA256"].filter((name) => !added.includes(name)) };
}

if (import.meta.main) {
  try {
    const { added, kept } = await addMissingSecrets(process.cwd());
    console.log(`Added to ${ENV_FILE}: ${added.join(", ") || "nothing"}`);
    console.log(`Already set, left alone: ${kept.join(", ") || "none"}`);
    const key = await readIfPresent(join(process.cwd(), KEY_FILE));
    console.log(key ? CONNECT : `The key file is gone, and only its hash is saved. To make a new key, delete the MCP_KEY_SHA256 line from ${ENV_FILE} and run this again.`);
  } catch (error) {
    console.error(`Stopped: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
}
