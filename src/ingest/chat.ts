import { config } from "../config.ts";
import { sameSecret } from "./signature.ts";

/** When the daily job in vercel.json runs. Reels held by the limit start then. */
export const DAILY_HOUR_UTC = 1;

/** With "https://" or "www.", or a bare address with something after it. "Next.js" and "main.py" are not links. */
const LINK = /https?:\/\/\S|(?<![\w@.-])(?:www\.[\w-]+\.|(?:[\w-]+\.)+[a-z]{2,}\/)/i;
const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });

/** The code may be capitalised by a phone keyboard or sent with a few words, but it has to be there as a whole word. */
export function hasPairingCode(text: string): boolean {
  if (text.length > 200) return false;
  const words = text.toLowerCase().split(/\s+/).flatMap((word) => [word, word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")]);
  const expected = config().PAIRING_CODE.toLowerCase();
  return words.filter((word) => sameSecret(word, expected)).length > 0;
}

export function hasLink(text: string): boolean {
  return LINK.test(text);
}

/** Three words or more, in any language, also those written without spaces. */
export function isMoreThanSmallTalk(text: string): boolean {
  return [...WORDS.segment(text)].filter((part) => part.isWordLike).length >= 3;
}

export function limitReply(now: Date): string {
  const resumes = new Date(now);
  resumes.setUTCHours(DAILY_HOUR_UTC, 0, 0, 0);
  if (resumes <= now) resumes.setUTCDate(resumes.getUTCDate() + 1);
  const local = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(resumes);
  return `Saved, but I've hit today's limit. I'll start reading again after ${local({ hour: "numeric" })} ${local({ weekday: "long" })} (New York time). No need to resend.`;
}
