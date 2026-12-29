import { createHash, randomBytes } from "node:crypto";
import { appendFile, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";

// Both names match `.env*` in .gitignore, and `.env*.local` is also skipped by the Vercel CLI.
export const ENV_FILE = ".env.local";
export const KEY_FILE = ".env.mcp-key.local";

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

/** The key file is written before its hash is saved, so a crash in between loses nothing. */
async function mcpKeyHash(path: string): Promise<string> {
  let key = (await readIfPresent(path)).trim();
  if (!key) {
    key = random(32);
    await writeFile(path, `${key}\n`, { mode: 0o600 });
  }
  await chmod(path, 0o600);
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
  await appendFile(envPath, start + lines.map(([name, value]) => `${name}=${value}\n`).join(""), { mode: 0o600 });
  await chmod(envPath, 0o600);
  const added = lines.map(([name]) => name);
  return { added, kept: [...Object.keys(SECRETS), "MCP_KEY_SHA256"].filter((name) => !added.includes(name)) };
}

if (import.meta.main) {
  const { added, kept } = await addMissingSecrets(process.cwd());
  console.log(`Added to ${ENV_FILE}: ${added.join(", ") || "nothing"}`);
  console.log(`Already set, left alone: ${kept.join(", ") || "none"}`);
  console.log(`The key to paste into Claude is in ${KEY_FILE}. The other settings are explained in .env.example.`);
}
