import { config } from "../config.ts";
import { sameSecret } from "./signature.ts";

/** When the daily job in vercel.json runs. Reels held by the limit start then. */
export const DAILY_HOUR_UTC = 1;

const VIDEO_LINK = /(?<![\w.-])(?:https?:\/\/)?(?:[\w-]+\.)*(?:instagram\.com\/(?:share|stories)|tiktok\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|vimeo\.com)\//i;
const REQUEST = /^(?:what|which|who|where|when|how|find|show|search)\b(?:\s+\S+){3}/i;

/** The code may be capitalised by a phone keyboard or sent with a few words, but it has to be there as a whole word. */
export function hasPairingCode(text: string): boolean {
  if (text.length > 200) return false;
  const words = text.toLowerCase().split(/\s+/).flatMap((word) => [word, word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")]);
  const expected = config().PAIRING_CODE.toLowerCase();
  return words.filter((word) => sameSecret(word, expected)).length > 0;
}

export function hasVideoLink(text: string): boolean {
  return VIDEO_LINK.test(text);
}

/** A question, or a request to find something. Notes and small talk are not. */
export function asksSomething(text: string): boolean {
  const words = text.replace(/https?:\/\/\S+/gi, "").trim();
  return /[?\uFF1F]/.test(words) || REQUEST.test(words);
}

export function limitReply(now: Date): string {
  const resumes = new Date(now);
  resumes.setUTCHours(DAILY_HOUR_UTC, 0, 0, 0);
  if (resumes <= now) resumes.setUTCDate(resumes.getUTCDate() + 1);
  const local = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(resumes);
  return `Saved, but I've hit today's limit. I'll start reading again after ${local({ hour: "numeric" })} ${local({ weekday: "long" })} (New York time). No need to resend.`;
}
