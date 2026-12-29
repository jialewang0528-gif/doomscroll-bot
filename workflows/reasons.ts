import type { ErrorCode } from "../src/types.ts";

/** Why a reel could not be read in full. Kept apart from the stored error code, because he needs to know what to do. */
export type Why = "link" | "page" | "gone" | "too_large" | "quota" | "unreadable" | "internal";

export function whyFrom(code: string): Why {
  if (code === "video_too_large") return "too_large";
  if (code === "gemini_quota") return "quota";
  if (code.startsWith("media_")) return "gone";
  return code.startsWith("gemini_") ? "unreadable" : "internal";
}

export const ERROR_CODES: Record<Why, ErrorCode> = {
  link: "video_unavailable", page: "video_unavailable", gone: "video_unavailable", too_large: "video_too_large",
  quota: "reader_failed", unreadable: "reader_failed", internal: "internal",
};

/** Nothing could be saved. */
export const FAILED: Record<Why, string> = {
  link: "I can't read pasted links. Share the reel to me from inside Instagram instead.",
  page: "Instagram gave me only a link to that one, with no caption. Send me a screen recording of it.",
  gone: "Instagram wouldn't give me that one, and it had no caption. Send me a screen recording of it.",
  too_large: "That video is over 100 MB, too big for me. Send me a screen recording of the part you want.",
  quota: "I've used up today's reading limit. Send it again tomorrow.",
  unreadable: "I couldn't read that one. Send it again to retry, or send a screen recording.",
  internal: "Something broke on my side. Send it again to retry.",
};

/** Second line of the reply when only the caption was saved. */
export const PARTIAL: Record<Why, string> = {
  link: "Instagram gave me just a link. Send a screen recording for the rest.",
  page: "Instagram gave me just a link. Send a screen recording for the rest.",
  gone: "Instagram wouldn't give me the video. Send a screen recording for the rest.",
  too_large: "The video is over 100 MB. Send a screen recording of the part you want.",
  quota: "Today's reading limit is used up. Send it again tomorrow for the rest.",
  unreadable: "I couldn't read the video. Send it again, or send a screen recording.",
  internal: "Something broke on my side. Send it again for the rest.",
};
