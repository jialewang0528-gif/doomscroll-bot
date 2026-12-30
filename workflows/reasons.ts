import { replyTitle } from "../src/analyze/text.ts";
import { readsPages } from "../src/config.ts";
import type { ErrorCode } from "../src/types.ts";

export function reasonFor(code: string): ErrorCode {
  if (code === "video_too_large") return "too_large";
  if (code === "gemini_quota") return "quota";
  if (code.startsWith("media_")) return "gone";
  if (code.startsWith("page_")) return "page";
  return code.startsWith("gemini_") ? "unreadable" : "internal";
}

/** Nothing could be saved. */
export const FAILED: Record<ErrorCode, string> = {
  link: "I can't read pasted links. Share the reel to me from inside Instagram instead.",
  page: "Instagram gave me only a link to that one, with no caption. Send me a screen recording of it.",
  gone: "Instagram wouldn't give me that one, and it had no caption. Send me a screen recording of it.",
  too_large: "That video is over 100 MB, too big for me. Send me a screen recording of the part you want.",
  one_image: "I got only one image of that post and couldn't read it. Send me screenshots of the slides instead.",
  cover: "I couldn't get that video or read its cover. Send me the video itself.",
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
  cover: "Instagram won't share its video, or it's too big. I read its cover and the rest.",
  quota: "Today's reading limit is used up. Send it again tomorrow for the rest.",
  unreadable: "I couldn't read the video. Send it again, or send a screen recording.",
  internal: "Something broke on my side. Send it again for the rest.",
};

const SAVED: Partial<Record<ErrorCode, string>> = { one_image: "Saved one image", cover: "Saved, but without the video" };
/** What is true instead when the bot may open public pages. */
const WITH_PAGES: Partial<Record<ErrorCode, string>> = {
  one_image: "Instagram gave me just one picture. If there are more, tap Share, then Copy link, and paste it here. I'll read every slide.",
  page: "Instagram wouldn't show me that post. It may be private or deleted. Send it again later to retry.",
};

export type Ending = { failed: boolean; title: string; why: ErrorCode | null };
export function replyText({ failed, title, why }: Ending): string {
  if (failed) return (why === "page" && readsPages() && WITH_PAGES.page) || FAILED[why ?? "internal"];
  if (!why) return `Saved: ${replyTitle(title)}`;
  const line = (readsPages() && WITH_PAGES[why]) || PARTIAL[why];
  return `${SAVED[why] ?? "Saved, but only from its caption"}: ${replyTitle(title)}\n${line}`;
}
