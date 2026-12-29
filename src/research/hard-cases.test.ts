import { expect, test } from "vitest";
import type { Analysis } from "../types.ts";
import { findAll } from "./research.ts";

type Known = { name: string; stars: number; fork?: boolean; archived?: boolean; movedTo?: string };
/** A small GitHub that holds the traps. */
const GITHUB: Known[] = [
  { name: "facebook/react", stars: 230_000 }, { name: "someone/react", stars: 120 }, { name: "facebok/react", stars: 90 },
  { name: "langchain-ai/langchain", stars: 100_000 }, { name: "langchaln-ai/langchain", stars: 60 },
  { name: "microsoft/vscode", stars: 160_000 }, { name: "rnicrosoft/vscode", stars: 200 },
  { name: "openai/whisper", stars: 70_000 }, { name: "0penai/whisper", stars: 1500 },
  { name: "original/editor", stars: 800 }, { name: "bigfork/editor", stars: 9000, fork: true },
  { name: "old-name/app", stars: 0, movedTo: "new-name/app" }, { name: "new-name/app", stars: 7000 },
  { name: "oldcorp/lib", stars: 6000, archived: true },
  { name: "a/notes", stars: 900 }, { name: "b/notes", stars: 850 }, { name: "c/notes", stars: 700 }, { name: "d/notes", stars: 600 },
  { name: "tiny/newtool", stars: 4 }, { name: "meta/llama", stars: 5500 }, { name: "acme/to", stars: 6000 }, { name: "acme/tool", stars: 6000 },
  { name: "cursor/cursor", stars: 30_000 }, { name: "sup/superlong", stars: 200 },
];
const body = ({ name, stars, fork = false, archived = false }: Known) => ({
  full_name: name, name: name.split("/")[1], owner: { login: name.split("/")[0] }, description: null, stargazers_count: stars, forks_count: Math.ceil(stars / 10),
  created_at: "2020-01-01T00:00:00Z", pushed_at: "2026-12-01T00:00:00Z", license: { spdx_id: "MIT" }, archived, fork,
});
const plain = (name: string) => name.toLowerCase().replace(/[-_. ]/g, "");
const fetchFn: typeof fetch = async (input) => {
  const url = new URL(String(input));
  if (url.hostname === "generativelanguage.googleapis.com") {
    const content = [{ type: "text", text: "An editor.", annotations: [{ type: "url_citation", url: "https://www.cursor.com/pricing" }] }];
    return Response.json({ status: "completed", steps: [{ type: "model_output", content }] });
  }
  if (url.pathname.startsWith("/users/")) return Response.json({ created_at: "2015-01-01T00:00:00Z" });
  if (url.pathname === "/search/repositories") {
    const words = /^"(.*)" in:name$/.exec(url.searchParams.get("q")!)![1]!;
    return Response.json({ items: GITHUB.filter((repo) => !repo.movedTo && plain(repo.name.split("/")[1]!).includes(plain(words))).map(body) });
  }
  const id = /^\/repositories\/(\d+)$/.exec(url.pathname);
  const repo = id ? GITHUB[Number(id[1])] : GITHUB.find(({ name }) => url.pathname.toLowerCase() === `/repos/${name}`.toLowerCase());
  if (!repo) return Response.json({}, { status: 404 });
  if (!repo.movedTo) return Response.json(body(repo));
  return new Response(null, { status: 301, headers: { location: `https://api.github.com/repositories/${GITHUB.findIndex(({ name }) => name === repo.movedTo)}` } });
};

const named = (name: string, urlSeen: string | null = null, kind: "github_repo" | "tool" | "website" | "other" = "github_repo") => ({ name, urlSeen, kind });
type Case = [why: string, reel: Partial<Analysis> & { caption?: string }, expected: string[]];

/** Each finding is written as "match: first repo". */
const CASES: Case[] = [
  ["full URL on screen", { onScreenText: "https://github.com/facebook/react" }, ["confirmed: facebook/react"]],
  ["URL in the caption only", { caption: "Link: github.com/acme/tool!" }, ["confirmed: acme/tool"]],
  ["the GitHub page itself on screen", { onScreenText: "acme / tool\nCode Issues Pull requests", mentions: [named("acme/tool")] }, ["confirmed: acme/tool"]],
  ["heard, never shown", { speech: "go to github dot com acme tool", mentions: [named("acme/tool", "github.com/acme/tool")] }, ["likely: acme/tool"]],
  ["the model claims a URL that nobody can see", { onScreenText: "cool tool", mentions: [named("acme/tool", "https://github.com/acme/tool")] }, ["likely: acme/tool"]],
  ["typosquat: l for i", { onScreenText: "github.com/langchaln-ai/langchain" }, ["uncertain: langchaln-ai/langchain"]],
  ["typosquat: rn for m", { onScreenText: "github.com/rnicrosoft/vscode" }, ["uncertain: rnicrosoft/vscode"]],
  ["typosquat: zero for o, with bought stars", { onScreenText: "github.com/0penai/whisper" }, ["uncertain: 0penai/whisper"]],
  ["typosquat: missing letter", { onScreenText: "github.com/facebok/react" }, ["uncertain: facebok/react"]],
  ["lookalike Cyrillic letter in the URL", { onScreenText: "github.com/f\u0430cebook/react", mentions: [named("f\u0430cebook/react", "https://github.com/f\u0430cebook/react")] }, ["not_found: "]],
  ["lookalike host", { onScreenText: "https://github.com.evil.io/facebook/react", mentions: [named("facebook/react", "https://github.com.evil.io/facebook/react")] }, ["uncertain: "]],
  ["only a name, and it is famous", { speech: "React", mentions: [named("React")] }, ["likely: facebook/react"]],
  ["same name, several owners", { mentions: [named("notes")] }, ["uncertain: a/notes"]],
  ["same name, less known owner written out", { onScreenText: "github.com/someone/react" }, ["likely: someone/react"]],
  ["fork more popular than the original, by name", { mentions: [named("editor")] }, ["likely: bigfork/editor"]],
  ["original written out although its fork is bigger", { onScreenText: "github.com/original/editor" }, ["likely: original/editor"]],
  ["renamed", { onScreenText: "github.com/old-name/app" }, ["likely: new-name/app"]],
  ["archived", { onScreenText: "github.com/oldcorp/lib" }, ["confirmed: oldcorp/lib"]],
  ["deleted, and nothing similar", { onScreenText: "github.com/ghost/gone" }, ["not_found: "]],
  ["deleted, but others have the name", { onScreenText: "github.com/ghost/react" }, ["uncertain: facebook/react"]],
  ["misheard name", { speech: "lang chain", mentions: [named("Lang Chain")] }, ["likely: langchain-ai/langchain"]],
  ["misheard beyond recognition", { mentions: [named("lank shane")] }, ["not_found: "]],
  ["misread URL that lands on a repo nobody uses", { onScreenText: "github.com/tiny/newtool" }, ["likely: tiny/newtool"]],
  ["URL cut short on screen", { onScreenText: "github.com/acme/to...", mentions: [named("acme/to...", "github.com/acme/to...")] }, ["not_found: "]],
  ["Docker image with the same name as a repo", { onScreenText: "docker pull acme/tool\nfrom GitHub", mentions: [named("acme/tool")] }, ["likely: acme/tool"]],
  ["Hugging Face model with the same name as a repo", { onScreenText: "meta/llama", mentions: [named("meta/llama", "https://huggingface.co/meta/llama")] }, ["uncertain: "]],
  ["GitLab project with the same name as a repo", { onScreenText: "gitlab.com/acme/tool", mentions: [named("acme/tool", "https://gitlab.com/acme/tool")] }, ["uncertain: "]],
  ["npm scope with the same name as a repo", { onScreenText: "GitHub\nnpm i @acme/tool", mentions: [named("acme/tool")] }, ["likely: acme/tool"]],
  ["part of a longer path", { onScreenText: "GitHub src/acme/tool/index.ts", mentions: [named("acme/tool")] }, ["likely: acme/tool"]],
  ["paid product with no repo", { mentions: [named("Cursor", null, "tool")] }, ["likely: "]],
  ["paid product mistaken for a repo", { mentions: [named("Cursor")] }, ["likely: cursor/cursor"]],
  ["product whose sources are about something else", { mentions: [named("Zorblax", null, "tool")] }, ["uncertain: "]],
  ["an owner page, not a repo", { onScreenText: "github.com/facebook", mentions: [named("facebook", "github.com/facebook")] }, ["not_found: "]],
  ["a name of symbols only", { mentions: [named("???")] }, ["not_found: "]],
  ["nothing named", { speech: "just vibes" }, []],
  ["only people named", { mentions: [named("Bob", null, "other")] }, []],
];

test.each(CASES)("%s", async (_why, { caption, ...reel }, expected) => {
  const analysis: Analysis = { title: "t", summary: "s", speech: "", onScreenText: "", steps: [], mentions: [], ...reel };
  const found = (await findAll(analysis, caption ?? null, { fetchFn, now: new Date("2026-12-29T00:00:00Z") })).findings;
  expect(found.map(({ match, repos }) => `${match}: ${repos[0]?.fullName ?? ""}`)).toEqual(expected);
  // Everything short of sure shows its reason or its candidates.
  for (const { match, repos } of found) if (match === "uncertain" && repos[0]) expect(repos[0].signals[0]).toMatch(/name|owner/i);
});

test("a less known repo is told apart from the famous one with its name", async () => {
  const analysis: Analysis = { title: "t", summary: "s", speech: "", onScreenText: "github.com/someone/react", steps: [], mentions: [] };
  const [found] = (await findAll(analysis, null, { fetchFn })).findings;
  expect(found!.repos[0]!.signals).toContain("A far more popular repo has the same name: facebook/react");
});
