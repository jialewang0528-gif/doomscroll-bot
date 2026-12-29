import { createHash, timingSafeEqual } from "node:crypto";
import { localhostAllowedHostnames } from "@modelcontextprotocol/server";

/** Exactly what scripts/new-secrets.ts makes: 32 random bytes as base64url. */
const HEADER = /^Bearer ([A-Za-z0-9_-]{43})$/;

/** Never throws. The endpoint takes no query parameters, so any query string is refused in case it holds the key. */
export function isAuthorized(request: Request, keySha256: string): boolean {
  if (request.url.includes("?")) return false;
  const key = HEADER.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!key) return false;
  const presented = createHash("sha256").update(key).digest();
  const expected = Buffer.from(keySha256, "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Vercel sets these itself. Anywhere else, only localhost is served. */
export function allowedHosts(env: Record<string, string | undefined> = process.env): string[] {
  const deployed = [env.VERCEL_PROJECT_PRODUCTION_URL, env.VERCEL_URL].filter((host): host is string => !!host);
  return deployed.length > 0 ? deployed : localhostAllowedHostnames();
}
