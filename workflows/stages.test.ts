import { afterEach, describe, expect, test, vi } from "vitest";
import { Failure } from "../src/media/failure.ts";
import { Analysis, type ErrorCode } from "../src/types.ts";
import { asFailure, readProblem, replyText, retryAfterMs, searchText } from "./stages.ts";

afterEach(() => vi.unstubAllEnvs());

describe("what the owner reads", () => {
  test.each<[ErrorCode, string]>([
    ["video_unavailable", "I couldn't open that one, and it had no caption to save. Send me a screen recording of it instead."],
    ["video_too_large", "That video is too big for me (over 100 MB). Send me a screen recording of the part you want."],
    ["reader_failed", "I couldn't read that one. Send it again to retry, or send a screen recording."],
    ["storage_failed", "I couldn't store that one. Send it again to retry."],
    ["internal", "Something broke on my side. Send it again to retry."],
  ])("%s", (error, text) => {
    expect(replyText("failed", false, "", error)).toBe(text);
    expect(text.length).toBeLessThan(120);
  });

  test("success, full and partial", () => {
    expect(replyText("ready", false, "A title", null)).toBe("Saved: A title");
    expect(replyText("ready", true, "A title", null)).toBe("Saved, but I could only read the caption: A title");
  });
});

test.each([["video_too_large", "video_too_large"], ["media_http_404", "video_unavailable"], ["gemini_blocked", "reader_failed"], ["database_unreachable", "internal"]])(
  "the failure %s is reported as %s", (code, expected) => expect(readProblem(new Failure(code, "never"))).toBe(expected));

test("our own errors become codes, and only an unreachable database is waited for", () => {
  const secret = "postgres://user:password@host";
  const postgres = (code: string) => Object.assign(new Error(secret), { code });
  expect(asFailure(postgres("22P05"))).toMatchObject({ message: "internal_error", retry: "again" });
  expect(asFailure(new TypeError(secret))).toMatchObject({ message: "internal_error", retry: "again" });
  expect(asFailure(Analysis.safeParse({}).error)).toMatchObject({ message: "internal_error", retry: "again" });
  for (const error of [postgres("ECONNREFUSED"), postgres("57P01"), new Error(secret), secret]) {
    expect(asFailure(error)).toMatchObject({ message: "database_unreachable", retry: "wait" });
  }
});

test("schedules are in seconds", () => {
  vi.stubEnv("STAGE_RETRY_DELAY_MS", undefined);
  expect(retryAfterMs(30)).toBe(30_000);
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
