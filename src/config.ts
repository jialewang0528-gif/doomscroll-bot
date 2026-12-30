import * as z from "zod";

const secret = z.string().min(16);

const Env = z.object({
  DATABASE_URL: z.string().startsWith("postgres"),
  META_APP_SECRET: secret,
  META_VERIFY_TOKEN: secret,
  IG_ACCOUNT_ID: z.string().regex(/^\d+$/),
  PAIRING_CODE: secret,
  GEMINI_API_KEY: secret,
  MCP_KEY_SHA256: z.string().regex(/^[0-9a-f]{64}$/),
  TOKEN_ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/),
  CRON_SECRET: secret,
  GITHUB_TOKEN: secret.optional(),
  READ_PUBLIC_PAGES: z.enum(["on", "off"]).default("off"),
  DAILY_ITEM_CAP: z.coerce.number().int().min(1).max(1000).default(50),
});
export type Config = z.infer<typeof Env>;

/** Names the bad variables only. Values never reach the error. */
export function parseConfig(env: Record<string, string | undefined>): Config {
  // A setting left blank in a dashboard or .env file means it is not set.
  const parsed = Env.safeParse(Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim())));
  if (parsed.success) return parsed.data;
  const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
  throw new Error(`Missing or invalid settings: ${names.join(", ")}`);
}

/** Whether the owner lets the bot open a post's public page. */
export const readsPages = () => config().READ_PUBLIC_PAGES === "on";

let cached: Config | undefined;
export function config(): Config {
  return (cached ??= parseConfig(process.env));
}
