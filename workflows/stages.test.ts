import { describe, expect, test } from "vitest";
import { Analysis as AnalysisSchema, type Analysis } from "../src/types.ts";
import { ERROR_CODES, FAILED, whyFrom, type Why } from "./reasons.ts";
import { asFailure, replyText, searchText } from "./stages.ts";

describe("what the owner reads", () => {
  const full = { failed: false, partial: false, oneImage: false, title: "A title" };
  const [failed, partial] = [{ ...full, failed: true, title: "" }, { ...full, partial: true }];
  const reasons = Object.keys(FAILED) as Why[];

  test.each<[Why, string]>([
    ["link", "I can't read pasted links. Share the reel to me from inside Instagram instead."],
    ["page", "Instagram gave me only a link to that one, with no caption. Send me a screen recording of it."],
    ["gone", "Instagram wouldn't give me that one, and it had no caption. Send me a screen recording of it."],
    ["too_large", "That video is over 100 MB, too big for me. Send me a screen recording of the part you want."],
    ["quota", "I've used up today's reading limit. Send it again tomorrow."],
    ["unreadable", "I couldn't read that one. Send it again to retry, or send a screen recording."],
    ["internal", "Something broke on my side. Send it again to retry."],
  ])("a failure: %s", (why, text) => expect(replyText(failed, why)).toBe(text));

  test.each<[Why, string]>([
    ["page", "Saved, but only from its caption: A title\nInstagram gave me just a link. Send a screen recording for the rest."],
    ["too_large", "Saved, but only from its caption: A title\nThe video is over 100 MB. Send a screen recording of the part you want."],
    ["quota", "Saved, but only from its caption: A title\nToday's reading limit is used up. Send it again tomorrow for the rest."],
  ])("a partial reading: %s", (why, text) => expect(replyText(partial, why)).toBe(text));

  test("every one is short and says what to do next", () => {
    expect(replyText(full, null)).toBe("Saved: A title");
    expect(replyText({ ...partial, oneImage: true }, null)).toBe("Saved one image: A title\nIf the post has more slides, send me screenshots of them.");
    for (const why of reasons) {
      for (const text of [replyText(failed, why), replyText(partial, why)]) {
        expect(text.length).toBeLessThan(130);
        expect(text).toMatch(/\b[Ss]end\b|Share/);
      }
    }
  });
});

test.each([["video_too_large", "too_large", "video_too_large"], ["media_http_404", "gone", "video_unavailable"], ["gemini_blocked", "unreadable", "reader_failed"], ["gemini_quota", "quota", "reader_failed"], ["database_unreachable", "internal", "internal"], ["killed", "internal", "internal"]])(
  "the failure %s is told as %s and stored as %s", (code, why, stored) => {
    expect(whyFrom(code)).toBe(why);
    expect(ERROR_CODES[whyFrom(code)]).toBe(stored);
  });

test("our own errors become codes, and only an unreachable database is waited for", () => {
  const secret = "postgres://user:password@host";
  const postgres = (code: string) => Object.assign(new Error(secret), { code });
  expect(asFailure(postgres("22P05"))).toMatchObject({ message: "internal_error", retry: "again" });
  expect(asFailure(new TypeError(secret))).toMatchObject({ message: "internal_error", retry: "again" });
  expect(asFailure(AnalysisSchema.safeParse({}).error)).toMatchObject({ message: "internal_error", retry: "again" });
  for (const error of [postgres("ECONNREFUSED"), postgres("57P01"), new Error(secret), secret]) {
    expect(asFailure(error)).toMatchObject({ message: "database_unreachable", retry: "wait" });
  }
});

test("a repo is found by its full name even if the reel only said its short name", () => {
  const analysis: Analysis = { title: "t", summary: "s", speech: "", onScreenText: "", steps: [], mentions: [{ name: "tool", kind: "github_repo", urlSeen: null }] };
  const repo = { fullName: "acme/tool", url: "", description: null, stars: 1, forks: 1, createdAt: "", pushedAt: "", license: null, archived: false, isFork: false, ownerCreatedAt: null, signals: [] };
  expect(searchText(analysis, null, { findings: [{ mention: "tool", match: "likely", repos: [repo], webSummary: null, sources: [] }], howToUse: null })).toContain("acme/tool");
});

test("a word that only appears in the steps can be searched", () => {
  const analysis: Analysis = { title: "t", summary: "s", speech: "", onScreenText: "", steps: ["Open Raycast"], mentions: [] };
  expect(searchText(analysis, null, null)).toContain("Raycast");
});
