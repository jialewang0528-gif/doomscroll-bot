import { afterEach, expect, test, vi } from "vitest";
import { lookUpRepo } from "./github.ts";

const now = new Date("2026-12-29T12:00:00Z");
const REPO = {
  full_name: "acme/tool", name: "tool", owner: { login: "acme" }, description: `d\0${"x".repeat(600)}`, stargazers_count: 6000, forks_count: 300,
  created_at: "2026-06-01T00:00:00Z", pushed_at: "2026-12-29T01:00:00Z", license: { spdx_id: "NOASSERTION" }, archived: false, fork: false,
};
const ref = { owner: "acme", name: "tool" };
const github = (repo: object) => vi.fn<typeof fetch>(async (input) => Response.json(String(input).includes("/users/") ? { created_at: "2015-01-01T00:00:00Z" } : repo));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

test("every fact is copied from GitHub", async () => {
  const { repos: [facts] } = await lookUpRepo(ref, "", { fetchFn: github(REPO), now });
  expect(facts).toEqual({
    fullName: "acme/tool", url: "https://github.com/acme/tool", description: `d${"x".repeat(499)}`, stars: 6000, forks: 300, createdAt: REPO.created_at, pushedAt: REPO.pushed_at,
    license: "Other", archived: false, isFork: false, ownerCreatedAt: "2015-01-01T00:00:00Z", signals: ["Created 7 months ago", "Last push today", "Owner account created 11 years ago"],
  });
  const { repos: [empty] } = await lookUpRepo(ref, "", { fetchFn: github({ ...REPO, pushed_at: null, license: null, description: null }), now });
  expect(empty).toMatchObject({ pushedAt: REPO.created_at, license: null, description: null });
  expect(empty!.signals).toContain("Nothing has been pushed to it");
});

test("requests never follow a redirect by themselves, and carry the token only when there is one", async () => {
  const fetchFn = github(REPO);
  await lookUpRepo(ref, "", { fetchFn, now });
  const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "repo-lookup" };
  for (const [, init] of fetchFn.mock.calls) expect(init).toEqual({ redirect: "manual", signal: expect.any(AbortSignal), headers });
  vi.stubEnv("GITHUB_TOKEN", "test-github-token-value");
  vi.resetModules();
  const fresh = await import("./github.ts");
  await fresh.lookUpRepo(ref, "", { fetchFn, now });
  expect(fetchFn.mock.calls.at(-1)![1]!.headers).toEqual({ ...headers, authorization: "Bearer test-github-token-value" });
});

test.each([
  ["rate limit", () => new Response("", { status: 403 }), "github_http_403", "wait"],
  ["outage", () => new Response("", { status: 502 }), "github_http_502", "wait"],
  ["bad token", () => new Response("", { status: 401 }), "github_http_401", "never"],
  ["nonsense", () => Response.json({ ...REPO, created_at: "yesterday" }), "github_bad_shape", "again"],
  ["redirect loop", () => new Response(null, { status: 301, headers: { location: "https://api.github.com/x" } }), "github_too_many_redirects", "never"],
])("%s", async (_name, response, message, retry) => {
  await expect(lookUpRepo(ref, "", { fetchFn: async () => response(), now })).rejects.toMatchObject({ message, retry });
});

test("a repo almost nobody uses says so", async () => {
  const { repos } = await lookUpRepo(ref, "github.com/acme/tool", { fetchFn: async (input) => (String(input).includes("/search/") ? Response.json({ items: [] }) : github({ ...REPO, stargazers_count: 3 })(input)), now });
  expect(repos[0]!.signals[0]).toContain("check the spelling");
});
