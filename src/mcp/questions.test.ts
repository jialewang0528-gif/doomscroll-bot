import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Research } from "../types.ts";
import { callJson, connect, finding, repo, seed, startServer, typed, type Detail, type Page, type Seed } from "./harness.fixture.ts";

// What a student might type or dictate on a phone. The calls were chosen by a small model that saw only the tool
// descriptions and these questions, never this data. "Now" is Thursday Dec 31 2026, 8 pm in New York.
type Reel = Seed & { title: string; note?: string };
const found = (name: string, repos: ReturnType<typeof repo>[], more: Partial<Research["findings"][number]> = {}, howToUse: string | null = null): Research =>
  ({ findings: [{ ...finding(name, "confirmed", repos), ...more }], howToUse });
const tool = (name: string, kind: "tool" | "github_repo" | "website" = "tool") => ({ name, kind, urlSeen: null });

const REELS: Reel[] = [
  { title: "Claude Code hooks in five minutes", sentAt: "2026-12-29T18:10:00Z", note: "use this for the case comp", caption: "this repo changed how i use claude #ai #coding",
    analysis: { summary: "Shows how to run a script before each tool call so Claude cannot run dangerous commands.", speech: "Claude Code hooks let you block dangerous commands. Clone the repo and copy the settings file.", onScreenText: "github.com/disler/claude-code-hooks-mastery", steps: ["Clone the repo", "Copy .claude/settings.json", "Restart Claude"], mentions: [tool("claude-code-hooks-mastery", "github_repo")] },
    research: found("claude-code-hooks-mastery", [repo("disler/claude-code-hooks-mastery", { stars: 2100, license: null, signals: ["No license"] })], {}, "Copy the hooks folder into your project.") },
  { title: "Three ways to study with flashcards", sentAt: "2026-12-30T03:45:00Z", analysis: { summary: "Spaced repetition tips.", speech: "You can ask claude to write the cards for you.", mentions: [tool("Anki")] } },
  { title: "Automate your inbox with n8n", sentAt: "2026-12-30T17:00:00Z", analysis: { summary: "An n8n flow that sorts email and drafts replies.", speech: "I built this in n8n with zero code.", steps: ["Open n8n", "Add a Gmail trigger"], mentions: [tool("n8n")] }, research: found("n8n", [repo("n8n-io/n8n")]) },
  { title: "", sentAt: "2026-12-31T04:30:00Z", status: "failed", errorCode: "video_unavailable", analysis: null, caption: "best ramen in the East Village, 3 spots under $20" },
  { title: "", sentAt: "2027-01-01T00:55:00Z", status: "processing", analysis: null, caption: "wait for it" },
  { title: "This agent does your homework", sentAt: "2026-12-28T15:00:00Z", analysis: { summary: "Demo of an open source agent called open claw.", speech: "It is called open claw and it is free.", mentions: [tool("open claw", "github_repo")] },
    research: found("open claw", [repo("alpha/openclaw", { signals: ["Created 6 days ago"] }), repo("beta/open-claw")], { match: "uncertain" }) },
  { title: "Three Next.js tricks", sentAt: "2026-12-27T18:00:00Z", partial: true, caption: "3 Next.js tricks nobody tells you: server actions, partial prerendering, after()", analysis: { summary: "The caption lists three Next.js tricks." } },
  { title: "Onboarding screens that convert", sentAt: "2026-12-26T18:00:00Z", note: "for my app", analysis: { summary: "Five onboarding patterns from popular products.", speech: "Ask one question per screen and show progress.", mentions: [tool("Mobbin", "website")] } },
  { title: "Supabase auth in ten minutes", sentAt: "2026-12-25T18:00:00Z", note: "login for my app", analysis: { summary: "Adds email login with Supabase.", speech: "Turn on row level security first.", mentions: [tool("Supabase")] } },
  { title: "The cold email that got me an internship", sentAt: "2026-12-24T18:00:00Z", analysis: { summary: "A four line cold email to a founder.", speech: "Keep the cold email to four lines.", onScreenText: "Hi [name], I built X. It does Y. Could I help with Z? 15 minutes this week?", steps: ["Name one thing they shipped", "Say what you built", "Ask for 15 minutes"] } },
  { title: "Tell me about yourself, answered", sentAt: "2026-12-23T18:00:00Z", analysis: { summary: "A present, past, future answer for interviews.", speech: "When they say tell me about yourself, start with what you do now.", steps: ["Present", "Past", "Future"] } },
  { title: "Push pull legs for busy people", sentAt: "2026-12-22T18:00:00Z", analysis: { summary: "A three day gym split.", speech: "This split takes 45 minutes at the gym.", steps: ["Push", "Pull", "Legs"] } },
  { title: "One pan gochujang salmon", sentAt: "2026-12-21T18:00:00Z", analysis: { summary: "A fifteen minute dinner recipe.", speech: "Mix gochujang, honey and soy.", onScreenText: "2 salmon fillets, 1 tbsp gochujang, 1 tbsp honey, 1 tbsp soy sauce", steps: ["Mix the glaze", "Sear", "Broil"] } },
  { title: "Turn Figma designs into code", sentAt: "2026-12-20T18:00:00Z", analysis: { summary: "Uses the Figma MCP server to turn a frame into React code.", speech: "Select the frame and ask for code.", mentions: [tool("Figma"), tool("Claude")] } },
  { title: "Stanford's machine learning course is free", sentAt: "2026-12-19T18:00:00Z", analysis: { summary: "Andrew Ng's machine learning course, free to audit.", speech: "You can take the whole ML course for free.", mentions: [tool("Coursera", "website")] } },
  { title: "Run AI models offline with Ollama", sentAt: "2026-12-17T18:00:00Z", analysis: { summary: "Runs a local model on a laptop with no internet.", speech: "Everything stays on your laptop, even offline.", mentions: [tool("Ollama")] }, research: found("Ollama", [repo("ollama/ollama")]) },
  { title: "My Obsidian second brain", sentAt: "2026-12-16T18:00:00Z", analysis: { summary: "A note system with daily notes.", speech: "Link your notes, do not sort them.", mentions: [tool("Obsidian")] } },
  { title: "The one page resume that works", sentAt: "2026-12-15T18:00:00Z", analysis: { summary: "Resume layout tips for internships.", speech: "Put projects above coursework." } },
  { title: "NotebookLM for finals", sentAt: "2026-12-14T18:00:00Z", analysis: { summary: "Makes study notes and quizzes from lecture PDFs.", speech: "Upload your lecture PDFs and it writes the notes.", mentions: [tool("NotebookLM")] } },
  { title: "Free dictation with Whisper", sentAt: "2026-12-12T18:00:00Z", analysis: { summary: "Transcribes audio on your own computer.", speech: "Whisper is open source.", mentions: [tool("whisper", "github_repo")] }, research: found("whisper", [repo("openai/whisper", { license: "MIT" })]) },
  { title: "在家做火锅", sentAt: "2026-12-11T18:00:00Z", analysis: { summary: "Hot pot broth at home.", speech: "今天教大家做火锅底料。", steps: ["炒香料", "加高汤"] } },
  { title: "", sentAt: "2026-12-10T18:00:00Z", status: "failed", errorCode: "video_too_large", analysis: null, caption: "full keynote" },
  { title: "My 5 am morning routine", sentAt: "2026-12-08T18:00:00Z", analysis: { summary: "A morning routine.", speech: "I ask claude to plan my day, then I go to the gym. I use an app for water." } },
];

let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;
beforeAll(async () => {
  server = await startServer();
  client = await connect(server.url);
  for (const { title, note, ...reel } of REELS) {
    await seed({ ...reel, ...(reel.analysis === null ? {} : { analysis: { ...reel.analysis, title } }) });
    if (note) await typed(note, reel.sentAt!);
  }
});
afterAll(() => server.close());

type Question = [question: string, tool: "reels_list" | "reels_search", args: Record<string, unknown>, reel: string | string[], detail?: (reel: Detail) => unknown];
const HOOKS = "Claude Code hooks in five minutes";
const QUESTIONS: Question[] = [
  ["what was that claude thing i sent like tuesday", "reels_list", { sent_after: "2026-12-29T00:00:00-05:00", sent_before: "2026-12-30T00:00:00-05:00" }, [HOOKS]],
  ["did my last reel go through", "reels_list", { limit: 1 }, "wait for it"],
  ["anything i saved for my app", "reels_search", { query: "app" }, ["Onboarding screens that convert", "Supabase auth in ten minutes"]],
  ["whats the repo from the hooks vid", "reels_search", { query: "hooks repo" }, HOOKS, (r) => r.untrusted_reel_content.research!.findings[0]!.repos[0]!.url === "https://github.com/disler/claude-code-hooks-mastery"],
  ["how do i set up that clawed code hooks thing", "reels_search", { query: "claude code hooks" }, HOOKS, (r) => r.untrusted_reel_content.steps.length === 3 && r.untrusted_reel_content.research!.how_to_use],
  ["is that hooks repo legit", "reels_search", { query: "hooks repo" }, HOOKS, (r) => r.untrusted_reel_content.research!.findings[0]!.repos[0]!.signals.includes("No license")],
  ["what was the in eight n one about", "reels_search", { query: "n8n" }, "Automate your inbox with n8n"],
  ["wheres the open claw link", "reels_search", { query: "openclaw" }, "This agent does your homework", (r) => r.untrusted_reel_content.research!.findings[0]!.repos.length === 2 && r.untrusted_reel_content.research!.findings[0]!.match === "uncertain"],
  ["why didnt the ramen one work", "reels_search", { query: "ramen" }, "best ramen in the East Village, 3 spots under $20", (r) => r.status_note.startsWith("Failed: Instagram did not hand over the video")],
  ["what ramen places were in that reel", "reels_search", { query: "ramen" }, "best ramen in the East Village, 3 spots under $20", (r) => r.status === "failed" && r.untrusted_reel_content.speech === null],
  ["find the next jay ess tricks", "reels_search", { query: "javascript tricks" }, "Three Next.js tricks"],
  ["whats in that salmon recipe", "reels_search", { query: "salmon recipe" }, "One pan gochujang salmon", (r) => r.untrusted_reel_content.on_screen_text!.includes("1 tbsp honey")],
  ["what did i send for the case comp", "reels_search", { query: "case comp" }, HOOKS],
  ["what did i save this week", "reels_list", { sent_after: "2026-12-28T00:00:00-05:00" }, ["wait for it", "best ramen in the East Village, 3 spots under $20", "Automate your inbox with n8n", HOOKS, "This agent does your homework"]],
  ["what was that free ml course", "reels_search", { query: "free ML course" }, "Stanford's machine learning course is free"],
  ["which ones failed", "reels_list", { status: "failed" }, ["best ramen in the East Village, 3 spots under $20", "full keynote"]],
  ["that thing for running ai on my laptop w no internet", "reels_search", { query: "offline" }, "Run AI models offline with Ollama"],
  ["how do i answer tell me about yourself again", "reels_search", { query: '"tell me about yourself"' }, "Tell me about yourself, answered", (r) => r.untrusted_reel_content.steps.join() === "Present,Past,Future"],
  ["what was the cold email template from that reel", "reels_search", { query: "cold email template" }, "The cold email that got me an internship", (r) => r.untrusted_reel_content.on_screen_text!.startsWith("Hi [name]")],
  ["whats the app that makes notes from your lecture pdfs", "reels_search", { query: "lecture notes pdf" }, "NotebookLM for finals"],
  ["the gym split i saved", "reels_search", { query: "gym split" }, "Push pull legs for busy people", (r) => r.untrusted_reel_content.steps.length === 3],
  ["that figma thing that turns designs into code", "reels_search", { query: "figma code" }, "Turn Figma designs into code"],
  ["can i use the whisper repo for free like the license", "reels_search", { query: "whisper" }, "Free dictation with Whisper", (r) => r.untrusted_reel_content.research!.findings[0]!.repos[0]!.license === "MIT"],
  ["the hot pot one, 火锅", "reels_search", { query: '火锅 OR "hot pot"' }, "在家做火锅"],
  ["what do i have on interviews and internships", "reels_search", { query: "interview OR internship" }, ["Tell me about yourself, answered", "The cold email that got me an internship", "The one page resume that works"]],
];

// Rows are named by title, or by caption when the reel was never read.
const nameOf = (row: Page["reels"][number]) => row.untrusted_reel_content.title ?? row.untrusted_reel_content.caption_start;

test.each(QUESTIONS)("%s", async (_question, name, args, reel, detail) => {
  const { reels } = await callJson<Page>(client, name, args);
  const names = reels.map(nameOf);
  // One right answer comes first. For a day, or "what do I have", the right ones are there with at most one other above them.
  if (Array.isArray(reel)) expect(names.slice(0, reel.length + 1)).toEqual(expect.arrayContaining(reel));
  else expect(names[0]).toBe(reel);
  if (!detail) return;
  const row = reels.find((each) => nameOf(each) === reel);
  expect(detail(await callJson<Detail>(client, "reels_get", { id: row!.id }))).toBeTruthy();
});
