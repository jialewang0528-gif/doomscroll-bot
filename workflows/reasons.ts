import { replyTitle } from "../src/analyze/text.ts";
import type { ErrorCode } from "../src/types.ts";

export function reasonFor(code: string): ErrorCode {
  if (code === "video_too_large") return "too_large";
  if (code === "gemini_quota") return "quota";
  if (code.startsWith("media_")) return "gone";
  return code.startsWith("gemini_") ? "unreadable" : "internal";
}

/** Nothing could be saved. */
export const FAILED: Record<ErrorCode, string> = {
  link: "I can't read pasted links. Share the reel to me from inside Instagram instead.",
  page: "Instagram gave me only a link to that one, with no caption. Send me a screen recording of it.",
  gone: "Instagram wouldn't give me that one, and it had no caption. Send me a screen recording of it.",
  too_large: "That video is over 100 MB, too big for me. Send me a screen recording of the part you want.",
  one_image: "I got only one image of that post and couldn't read it. Send me screenshots of the slides instead.",
  quota: "I've used up today's reading limit. Send it again tomorrow.",
  unreadable: "I couldn't read that one. Send it again to retry, or send a screen recording.",
  internal: "Something broke on my side. Send it again to retry.",
};

/** Second line of the reply when something is missing. */
export const PARTIAL: Record<ErrorCode, string> = {
  link: "Instagram gave me just a link. Send a screen recording for the rest.",
  page: "Instagram gave me just a link. Send a screen recording for the rest.",
  gone: "Instagram wouldn't give me the video. Send a screen recording for the rest.",
  too_large: "The video is over 100 MB. Send a screen recording of the part you want.",
  one_image: "If the post has more slides, send me screenshots of them.",
  quota: "Today's reading limit is used up. Send it again tomorrow for the rest.",
  unreadable: "I couldn't read the video. Send it again, or send a screen recording.",
  internal: "Something broke on my side. Send it again for the rest.",
};

export type Ending = { failed: boolean; title: string; why: ErrorCode | null };
export function replyText({ failed, title, why }: Ending): string {
  if (failed) return FAILED[why ?? "internal"];
  if (!why) return `Saved: ${replyTitle(title)}`;
  return `${why === "one_image" ? "Saved one image" : "Saved, but only from its caption"}: ${replyTitle(title)}\n${PARTIAL[why]}`;
}
