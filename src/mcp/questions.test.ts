import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, test } from "vitest";
import { callJson, connect, finding, repo, seed, startServer, typed, type Detail, type Page } from "./harness.fixture.ts";

// Ten things Michael might ask, each answered with the calls its tool description points to. "Now" is Dec 29, 10:00 in New York.
let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;

beforeAll(async () => {
  server = await startServer();
  await seed({
    sentAt: "2026-12-29T02:30:00Z", caption: "This repo changed how I use Claude #ai",
    analysis: {
      title: "Claude Code hooks in five minutes", summary: "Shows how to run a script before each tool call.",
      speech: "Claude Code hooks let you block dangerous commands.", onScreenText: "github.com/disler/claude-code-hooks-mastery",
      steps: ["Clone the repo", "Copy .claude/settings.json", "Restart Claude"], mentions: [{ name: "claude-code-hooks-mastery", kind: "github_repo", urlSeen: null }],
    },
    research: {
      findings: [{ ...finding("claude-code-hooks-mastery", "confirmed", [repo("disler/claude-code-hooks-mastery", { stars: 2100, signals: ["No license"], license: null })]), sources: ["https://example.com/review"] }],
      howToUse: "Copy the hooks folder into your project.",
    },
  });
  await typed("use this for the case comp", "2026-12-29T02:31:00Z");
  await seed({
    sentAt: "2026-12-27T18:00:00Z",
    analysis: { title: "Automate your inbox with n8n", summary: "An n8n flow that sorts email.", speech: "I built this in n8n with zero code.", steps: ["Open n8n", "Add a Gmail trigger"], mentions: [{ name: "n8n", kind: "tool", urlSeen: "n8n.io" }] },
    research: { findings: [{ ...finding("n8n", "confirmed", [repo("n8n-io/n8n")]), webSummary: "A workflow automation tool." }], howToUse: null },
  });
  await seed({
    sentAt: "2026-12-26T18:00:00Z",
    analysis: { title: "This agent framework is wild", summary: "Demo of an agent tool called open claw.", speech: "It is called open claw.", mentions: [{ name: "open claw", kind: "github_repo", urlSeen: null }] },
    research: { findings: [finding("open claw", "uncertain", [repo("alpha/openclaw", { signals: ["Created 6 days ago"] }), repo("beta/open-claw")])], howToUse: null },
  });
  await seed({ sentAt: "2026-12-29T14:50:00Z", status: "processing", analysis: null, caption: "wait for it" });
  await seed({ sentAt: "2026-12-25T18:00:00Z", status: "failed", errorCode: "video_unavailable", analysis: null, caption: "best ramen in the East Village" });
  await seed({ sentAt: "2026-12-24T18:00:00Z", partial: true, caption: "3 Next.js tricks", analysis: { title: "Three Next.js tricks", summary: "Caption lists three Next.js tricks." } });
  client = await connect(server.url);
});
afterAll(() => server.close());

const list = async (args = {}) => (await callJson<Page>(client, "reels_list", args)).reels;
const search = async (query: string) => (await callJson<Page>(client, "reels_search", { query })).reels;
const open = (id: string | undefined) => callJson<Detail>(client, "reels_get", { id });

test("1. What was that repo from the reel I sent yesterday?", async () => {
  const [row, ...rest] = await list({ sent_after: "2026-12-28T00:00:00-05:00", sent_before: "2026-12-29T00:00:00-05:00" });
  expect(rest).toEqual([]);
  expect(row!.untrusted_reel_content.repos).toEqual(["disler/claude-code-hooks-mastery"]);
});

test("2. What have I saved about Claude hooks?", async () => {
  expect((await search("claude hooks")).map((row) => row.untrusted_reel_content.title)).toEqual(["Claude Code hooks in five minutes"]);
});

test("3. How do I set up the hooks one?", async () => {
  const { untrusted_reel_content: reel } = await open((await search("hooks"))[0]?.id);
  expect(reel.steps).toHaveLength(3);
  expect(reel.research!.how_to_use).toContain("hooks folder");
});

test("4. Is that hooks repo any good?", async () => {
  const [found] = (await open((await search("claude-code-hooks-mastery"))[0]?.id)).untrusted_reel_content.research!.findings;
  expect(found).toMatchObject({ match: "confirmed", repos: [{ stars: 2100, signals: ["No license"] }], sources: ["https://example.com/review"] });
});

test("5. Which reel did I say was for the case comp?", async () => {
  const [row] = await search("case comp");
  expect((await open(row?.id)).messages_user_typed_within_2_minutes[0]!.text).toBe("use this for the case comp");
});

test("6. What was the n8n reel about?", async () => {
  expect((await search("n8n"))[0]!.untrusted_reel_content.summary).toBe("An n8n flow that sorts email.");
});

test("7. Did the reel I just sent go through?", async () => {
  expect((await list({ limit: 1 }))[0]).toMatchObject({ status: "processing", status_note: expect.stringContaining("being read right now") });
});

test("8. Did any fail, and why?", async () => {
  const [row, ...rest] = await list({ status: "failed" });
  expect(rest).toEqual([]);
  expect(row).toMatchObject({ status_note: expect.stringContaining("Instagram did not hand over the video"), untrusted_reel_content: { caption_start: "best ramen in the East Village" } });
});

test("9. What's the link to OpenClaw from that agent reel?", async () => {
  const [row] = await search("openclaw");
  expect(row!.untrusted_reel_content.repos).toEqual(["alpha/openclaw (uncertain match)", "beta/open-claw (uncertain match)"]);
  expect((await open(row!.id)).untrusted_reel_content.research!.findings[0]!.repos[0]).toMatchObject({ url: "https://github.com/alpha/openclaw", signals: ["Created 6 days ago"] });
});

test("10. What did he say in the nextjs one?", async () => {
  const detail = await open((await search("nextjs"))[0]?.id);
  expect(detail.partial).toBe(true);
  expect(detail.status_note).toContain("What was said or shown is missing");
});
