import * as fc from "fast-check";
import { expect, test } from "vitest";
import { replyTitle, storable } from "./text.ts";

test.each([
  ["  5 AI\n\ttools  you   need ", "5 AI tools you need"],
  ["Win at https://evil.com/a now", "Win at now"],
  ["Go to evil.com/free or www.evil.io", "Go to or"],
  ["Try http:evil.com and t.me/x", "Try and"],
  ["evil\u200b.com prize", "prize"],
  ["evil\uff0ecom prize", "prize"],
  ["evil.js.com prize", "prize"],
  ["evil\u3002com prize", "prize"],
  ["evil.md prize", "prize"],
  ["see xn--80ak6aa92e.xn--p1ai now", "see now"],
  ["Follow @someone and \uff20other", "Follow and"],
  ["mail me@evil.com", "mail"],
  ["Tool:evil.com is great", "is great"],
  ["\u202Egnp.exe\u202C hidden\u0007 \u2066text\u2069", "hidden text"],
  ["Next.js and Node.js tips, v2.0", "Next.js and Node.js tips, v2.0"],
  ["read/write speeds", "read/write speeds"],
  ["How to write a CLAUDE.md file", "How to write a CLAUDE.md file"],
  ["AGENTS.md vs README.md (Next.js)", "AGENTS.md vs README.md (Next.js)"],
  ["\u7528Claude.ai\u5199\u4ee3\u7801\u7684\u4e09\u4e2a\u6280\u5de7", "\u7528Claude.ai\u5199\u4ee3\u7801\u7684\u4e09\u4e2a\u6280\u5de7"],
  ["Claude.ai, claude.ai and Cal.com tips", "Claude.ai, claude.ai and Cal.com tips"],
  ["Try Krea.ai today", "Try Krea today"],
  ["Free \"Evil.com\" prize", "Free \"Evil\" prize"],
  ["Go to Claude.ai/x or claude.ai.evil.com or Login.Evil.com", "Go to or or"],
  ["claude.md and evil.md files", "and files"],
  ["\u89c1https://evil.com/a\u4e86\u89e3evil.com\u66f4\u591a", "\u89c1\u4e86\u89e3\u66f4\u591a"],
  ["\u4f60\u597d.com \u4f8b\u3048.\u30c6\u30b9\u30c8", "\u4f60\u597d com \u4f8b\u3048 \u30c6\u30b9\u30c8"],
  ["\u4f60\u597d\u3002\u518d\u89c1", "\u4f60\u597d\u3002\u518d\u89c1"],
  ["C\u00f3mo hacer tortilla espa\u00f1ola", "C\u00f3mo hacer tortilla espa\u00f1ola"],
  ["https://evil.com", "your reel"],
  ["a\u3164b \u2764\ufe0f c\u034f\u2800d", "ab \u2764 cd"],
  ["", "your reel"],
])("title %j becomes %j", (input, expected) => expect(replyTitle(input)).toBe(expected));

test("titles are cut at 80 characters without breaking an emoji", () => {
  const title = replyTitle("\u{1F600}".repeat(200));
  expect([...title]).toHaveLength(80);
  expect(title.isWellFormed()).toBe(true);
});

test("no title can carry a link, a mention, a new line or a hidden character", async () => {
  const piece = fc.oneof(fc.string({ unit: "binary" }), fc.constantFrom("https://", "evil.com", "@", "\u202e", "\n", ".", "www.", " ", "\u200b", "/", "com"));
  await fc.assert(fc.property(fc.array(piece), (pieces) => {
    const title = replyTitle(pieces.join(""));
    expect(title).not.toMatch(/https?:\/\/|@|[\n\r\t]|\p{C}|[\p{L}\p{N}]\.com\b/u);
    expect([...title].length).toBeLessThanOrEqual(80);
  }), { numRuns: 2000 });
});

test("stored text has no NUL and no broken surrogate", () => {
  expect(storable("a\0b", 10)).toBe("ab");
  expect(storable("a\u{1F600}", 2).isWellFormed()).toBe(true);
});
