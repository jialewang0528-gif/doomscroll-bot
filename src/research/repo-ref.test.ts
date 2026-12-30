import * as fc from "fast-check";
import { expect, test } from "vitest";
import { isWrittenIn, nearName, nearOwner, parseRepo, repoUrlsIn } from "./repo-ref.ts";

const ref = { owner: "vercel", name: "next.js" };

test.each([
  "vercel/next.js", "github.com/vercel/next.js", "https://github.com/vercel/next.js", "http://www.GitHub.com/vercel/next.js/tree/main?x=1#y",
  "https://github.com/vercel/next.js.git", " github.com/vercel/next.js. ",
])("%s is a repo", (text) => expect(parseRepo(text)).toEqual(ref));

test.each([
  null, "", "next.js", "github.com/vercel", "https://github.com/", "https://evil.com/vercel/next.js", "https://github.com.evil.com/a/b",
  "https://evilgithub.com/a/b", "https://gist.github.com/a/b", "https://user@github.com/a/b", "https://github.com:8443/a/b", "javascript://github.com/a/b",
  "github.com/../users", "github.com/a/..", "a/b c", "github.com/-a/b", "github.com/a--b/c", `github.com/${"a".repeat(40)}/b`, `github.com/a/${"b".repeat(101)}`,
  "github.com/v\u0435rcel/next.js", "github.com/vercel/n\u0435xt.js", "github.com/a%2f..%2fb/c", "github.com/a/b%00", "github.com/a/b...", "github.com/a/b\u2026",
])("%j is not a repo", (text) => expect(parseRepo(text)).toBeNull());

test("finds written URLs, and not lookalike hosts or letters", () => {
  const text = "Go: https://github.com/vercel/next.js, (github.com/a/b) evilgithub.com/x/y https://evil.com/github.com/x/y github.com/a/b\u0430c";
  expect(repoUrlsIn(text)).toEqual([ref, { owner: "a", name: "b" }]);
});

test.each([
  ["git clone https://github.com/vercel/next.js.git", true],
  ["GitHub: try vercel/next.js.", true],
  ["VERCEL/NEXT.JS on GitHub", true],
  ["vercel / next.js  Pull requests", true],
  ["try vercel/next.js.", false],
  ["GitHub: vercel/next.js...", false],
  ["GitHub: vercel/next.js\u2026", false],
  ["https://github.com/vercel/next.js\u2026", false],
  ["GitHub\ndocker pull vercel/next.js", false],
  ["GitHub\nhuggingface.co vercel/next.js", false],
  ["GitHub vercel/next.js-fake", false],
  ["GitHub evil-vercel/next.js", false],
  ["GitHub vercel/next.js.evil", false],
  ["GitHub vercel/next-js", false],
  ["GitHub x/vercel/next.js", false],
  ["GitHub v\u0435rcel/next.js", false],
])("%j shows vercel/next.js: %s", (text, expected) => expect(isWrittenIn(ref, text)).toBe(expected));

test.each([
  ["langchian", "langchain", true], ["claude-codes", "claude-code", true], ["vscode", "v5code", true], ["reactt", "react", true], ["rnermaid", "mermaid", true],
  ["react", "React", false], ["claude-code", "claudecode", false], ["vite", "vote", false], ["zod", "mod", false], ["claude-timer", "claude-code", false],
])("%s and %s are easily confused names: %s", (a, b, expected) => expect(nearName(a, b)).toBe(expected));

test.each([
  ["anthropic-ai", "anthropics", true], ["langchaln-ai", "langchain-ai", true], ["rnicrosoft", "microsoft", true], ["0penai", "openai", true], ["facebok", "facebook", true],
  ["facebook", "Facebook", false], ["someone", "facebook", false], ["bob", "rob", false],
])("%s and %s are easily confused owners: %s", (a, b, expected) => expect(nearOwner(a, b)).toBe(expected));

test("any name GitHub allows is found where it is written on a GitHub page, hyphens and dots included", async () => {
  const part = (extra: string) => fc.stringMatching(new RegExp(`^[a-z0-9][a-z0-9${extra}]{0,12}[a-z0-9]$`));
  await fc.assert(fc.asyncProperty(part("-"), part("._-"), async (owner, name) => {
    fc.pre(parseRepo(`${owner}/${name}`)?.name === name);
    const page = `${owner} / ${name}\nCode\nIssues 1\nPull requests`;
    expect(isWrittenIn({ owner, name }, page)).toBe(true);
    expect(isWrittenIn({ owner, name: `${name}x` }, page)).toBe(false);
  }));
  expect(isWrittenIn({ owner: "acme-labs", name: "a.b-c" }, "acme-labs / aXb-c\nIssues\nPull requests")).toBe(false);
});
