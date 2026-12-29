import * as fc from "fast-check";
import { expect, test } from "vitest";
import { replyTitle, storable } from "./text.ts";

test.each([
  ["  5 AI\n\ttools  you   need ", "5 AI tools you need"],
  ["Win at https://evil.com/a now", "Win at evil. com/a now"],
  ["Go to evil.com/free or www.evil.io", "Go to evil. com/free or www. evil. io"],
  ["Try http:evil.com and t.me/x", "Try http:evil. com and t. me/x"],
  ["evil\u200b.com prize", "evil. com prize"],
  ["evil\uff0ecom prize", "evil. com prize"],
  ["evil.js.com prize", "evil. js. com prize"],
  ["evil\u3002com prize", "evil\u3002 com prize"],
  ["evil.md prize", "evil. md prize"],
  ["see xn--80ak6aa92e.xn--p1ai now", "see xn--80ak6aa92e. xn--p1ai now"],
  ["Follow @someone and \uff20other", "Follow @ someone and @ other"],
  ["mail me@evil.com", "mail me@ evil. com"],
  ["Tool:evil.com is great", "Tool:evil. com is great"],
  ["\u202Egnp.exe\u202C hidden\u0007 \u2066text\u2069", "gnp. exe hidden text"],
  ["Next.js and Node.js tips, v2.0", "Next.js and Node.js tips, v2.0"],
  ["read/write speeds", "read/write speeds"],
  ["How to write a CLAUDE.md file", "How to write a CLAUDE.md file"],
  ["AGENTS.md vs README.md (Next.js)", "AGENTS.md vs README.md (Next.js)"],
  ["\u7528Claude.ai\u5199\u4ee3\u7801\u7684\u4e09\u4e2a\u6280\u5de7", "\u7528Claude.ai\u5199\u4ee3\u7801\u7684\u4e09\u4e2a\u6280\u5de7"],
  ["Claude.ai, claude.ai and Cal.com tips", "Claude.ai, claude.ai and Cal.com tips"],
  ["Try Krea.ai today", "Try Krea. ai today"],
  ["Free \"Evil.com\" prize", "Free \"Evil. com\" prize"],
  ["Go to Claude.ai/x or claude.ai.evil.com or Login.Evil.com", "Go to Claude. ai/x or claude. ai. evil. com or Login. Evil. com"],
  ["claude.md and evil.md files", "claude. md and evil. md files"],
  ["\u89c1https://evil.com/a\u4e86\u89e3evil.com\u66f4\u591a", "\u89c1evil. com/a\u4e86\u89e3evil. com\u66f4\u591a"],
  ["\u4f60\u597d.com \u4f8b\u3048.\u30c6\u30b9\u30c8", "\u4f60\u597d. com \u4f8b\u3048. \u30c6\u30b9\u30c8"],
  ["\u4f60\u597d\u3002\u518d\u89c1", "\u4f60\u597d\u3002\u518d\u89c1"],
  ["C\u00f3mo hacer tortilla espa\u00f1ola", "C\u00f3mo hacer tortilla espa\u00f1ola"],
  ["https://evil.com", "evil. com"],
  ["Go to https:a:////2130706433/x now", "Go to 2130706433/x now"],
  ["evil.\u5728\u7ebf prize", "evil. \u5728\u7ebf prize"],
  ["Stop using main.py for everything", "Stop using main. py for everything"],
  ["Open 203.0.113.5/i now", "Open 203. 0. 113. 5/i now"],
  ["a\u3164b \u2764\ufe0f c\u034f\u2800d", "ab \u2764 cd"],
  ["", "your reel"],
])("title %j becomes %j", (input, expected) => expect(replyTitle(input)).toBe(expected));

test("titles are cut at 80 characters without breaking an emoji", () => {
  const title = replyTitle("\u{1F600}".repeat(200));
  expect([...title]).toHaveLength(80);
  expect(title.isWellFormed()).toBe(true);
});

test("no word of a title is lost", async () => {
  const words = fc.array(fc.oneof(fc.webUrl(), fc.emailAddress(), fc.domain(), fc.stringMatching(/^[a-z]{1,9}(\.[a-z]{2,5}){0,2}$/), fc.constantFrom("main.py", "@everyone", "\u7528Krea.ai\u5199")), { maxLength: 4 });
  const letters = (text: string) => text.normalize("NFKC").replace(/[a-z][\w+.-]*:\/\//g, "").replace(/[^\p{L}\p{N}]/gu, "");
  await fc.assert(fc.property(words, (list) => {
    const title = list.join(" ");
    fc.pre(title.length < 50);
    return letters(title) === "" || letters(replyTitle(title)) === letters(title);
  }), { numRuns: 2000 });
});

test("no title can carry a link, a mention, a new line or a hidden character", async () => {
  const piece = fc.oneof(fc.string({ unit: "binary" }), fc.constantFrom("https://", "evil.com", "@", "\u202e", "\n", ".", "www.", " ", "\u200b", "/", "com"));
  await fc.assert(fc.property(fc.array(piece), (pieces) => {
    const title = replyTitle(pieces.join(""));
    expect(title).not.toMatch(/https?:\/\/|@\S|[\n\r\t]|\p{C}|[\p{L}\p{N}]\.com\b/u);
    expect([...title].length).toBeLessThanOrEqual(80);
  }), { numRuns: 2000 });
});

test("stored text has no NUL and no broken surrogate", () => {
  expect(storable("a\0b", 10)).toBe("ab");
  expect(storable("a\u{1F600}", 2).isWellFormed()).toBe(true);
});
