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
  ["https://evil.com", "your reel"],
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
    expect(title).not.toMatch(/https?:\/\/|@|[\n\r\t]|\p{C}|\w\.com\b/u);
    expect([...title].length).toBeLessThanOrEqual(80);
  }), { numRuns: 2000 });
});

test("stored text has no NUL and no broken surrogate", () => {
  expect(storable("a\0b", 10)).toBe("ab");
  expect(storable("a\u{1F600}", 2).isWellFormed()).toBe(true);
});
