import * as z from "zod";
import { config } from "../config.ts";
import { Failure, guarded, httpFailure } from "../media/failure.ts";
import type { Research } from "../types.ts";
import { storable } from "../analyze/text.ts";
import { isWrittenIn, looksAlike, parseRepo, refKey, sameName, type RepoRef } from "./repo-ref.ts";

type Finding = Research["findings"][number];
type RepoFacts = Finding["repos"][number];
type Options = { fetchFn?: typeof fetch; now?: Date };

const API = "https://api.github.com";
const DAY_MS = 86_400_000;

const Repo = z.object({
  full_name: z.string().refine((name) => parseRepo(name)),
  name: z.string(),
  description: z.string().nullable(),
  stargazers_count: z.number(),
  forks_count: z.number(),
  created_at: z.iso.datetime(),
  pushed_at: z.iso.datetime().nullable(),
  license: z.object({ spdx_id: z.string().regex(/^[\w.+-]{1,60}$/).nullable() }).nullable(),
  archived: z.boolean(),
  fork: z.boolean(),
  owner: z.object({ login: z.string().regex(/^[\w-]+$/) }),
});
type Repo = z.infer<typeof Repo>;
const SearchResult = z.object({ items: z.array(Repo) });
const Owner = z.object({ created_at: z.iso.datetime() });

/** Only ever talks to api.github.com. A missing thing is null. */
async function github<T>(path: string, schema: z.ZodType<T>, fetchFn: typeof fetch): Promise<T | null> {
  return guarded("github", async () => {
    const token = config().GITHUB_TOKEN;
    const signal = AbortSignal.timeout(15_000);
    let url = new URL(path, API);
    for (let hop = 0; hop < 3; hop++) {
      const response = await fetchFn(url, {
        redirect: "manual",
        signal,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "repo-lookup",
          ...(token && { authorization: `Bearer ${token}` }),
        },
      });
      // GitHub answers a renamed repo with a redirect.
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        url = new URL(location, url);
        if (url.origin !== API) throw new Failure("github_bad_redirect", "never");
        continue;
      }
      if (response.status === 404 || response.status === 451) return null;
      // GitHub also uses 403 for its rate limit.
      if (response.status === 403) throw new Failure("github_http_403", "wait");
      if (!response.ok) throw httpFailure("github", response.status);
      const parsed = schema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw new Failure("github_bad_shape", "again");
      return parsed.data;
    }
    throw new Failure("github_too_many_redirects", "never");
  });
}

const getRepo = (ref: RepoRef, fetchFn: typeof fetch) => github(`/repos/${ref.owner}/${ref.name}`, Repo, fetchFn);

/** Most-starred first. The name is reduced to plain characters and quoted, so it cannot add search operators. */
async function searchByName(name: string, fetchFn: typeof fetch): Promise<Repo[]> {
  const words = name.replace(/[^\w. -]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!/[a-z\d]/i.test(words)) return [];
  const query = new URLSearchParams({ q: `"${words}" in:name`, sort: "stars", order: "desc", per_page: "20" });
  const result = await github(`/search/repositories?${query}`, SearchResult, fetchFn);
  return (result?.items ?? []).toSorted((a, b) => b.stargazers_count - a.stargazers_count);
}

function ago(iso: string, now: Date): string {
  const days = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / DAY_MS));
  if (days === 0) return "today";
  if (days < 60) return `${days} day${days === 1 ? "" : "s"} ago`;
  if (days < 730) return `${Math.floor(days / 30)} months ago`;
  return `${Math.floor(days / 365.25)} years ago`;
}

/** Plain facts only. It never says a repo is safe. */
function signalsFor(repo: Repo, ownerCreatedAt: string | null, now: Date): string[] {
  const ageDays = Math.max(1, (now.getTime() - Date.parse(repo.created_at)) / DAY_MS);
  const stars = repo.stargazers_count;
  const signals = [`Created ${ago(repo.created_at, now)}`];
  signals.push(repo.pushed_at ? `Last push ${ago(repo.pushed_at, now)}` : "Nothing has been pushed to it");
  signals.push(ownerCreatedAt ? `Owner account created ${ago(ownerCreatedAt, now)}` : "Owner account age is unknown");
  if (repo.archived) signals.push("Archived: the owner stopped maintaining it");
  if (repo.fork) signals.push("This is a fork of another repo");
  if (!repo.license) signals.push("No license");
  if (stars >= 500 && ageDays < 30 && stars / ageDays > 100) signals.push(`${stars} stars in ${Math.ceil(ageDays)} days, which is unusual for its age`);
  if (stars >= 1000 && repo.forks_count < stars / 200) signals.push("Very few forks for its number of stars");
  return signals;
}

async function factsFor(repo: Repo, fetchFn: typeof fetch, now: Date, extra: string[] = []): Promise<RepoFacts> {
  const owner = await github(`/users/${repo.owner.login}`, Owner, fetchFn).catch(() => null);
  const license = repo.license?.spdx_id;
  return {
    fullName: repo.full_name,
    url: `https://github.com/${repo.full_name}`,
    description: repo.description === null ? null : storable(repo.description, 500),
    stars: repo.stargazers_count,
    forks: repo.forks_count,
    createdAt: repo.created_at,
    pushedAt: repo.pushed_at ?? repo.created_at,
    license: repo.license ? (license && license !== "NOASSERTION" ? license : "Other") : null,
    archived: repo.archived,
    isFork: repo.fork,
    ownerCreatedAt: owner?.created_at ?? null,
    signals: [...extra, ...signalsFor(repo, owner?.created_at ?? null, now)],
  };
}

async function finding(mention: string, match: Finding["match"], repos: Repo[], options: Required<Options>, warning: string[] = []): Promise<Finding> {
  const facts = await Promise.all(repos.slice(0, 3).map((repo, i) => factsFor(repo, options.fetchFn, options.now, i === 0 ? warning : [])));
  return { mention, match: facts.length === 0 ? "not_found" : match, repos: facts, webSummary: null, sources: [] };
}

/**
 * Looks up an owner/name. `writtenText` is what was on screen or in the caption.
 * "confirmed" needs the exact owner/name written there: hearing it, or the model saying it, is not enough.
 * It means "this is the repo the reel shows", not that the repo is good.
 */
export async function lookUpRepo(ref: RepoRef, writtenText: string, options: Options = {}): Promise<Finding> {
  const full = { fetchFn: options.fetchFn ?? fetch, now: options.now ?? new Date() };
  const shown = `${ref.owner}/${ref.name}`;
  const repo = await getRepo(ref, full.fetchFn);
  if (!repo) {
    const similar = (await searchByName(ref.name, full.fetchFn)).filter((other) => sameName(other.name, ref.name));
    return finding(shown, "uncertain", similar, full, [`${shown} does not exist on GitHub. This one only has the same name`]);
  }
  const others = repo.stargazers_count < 5000 ? await searchByName(ref.name, full.fetchFn) : [];
  const rival = others.find((other) => other.full_name !== repo.full_name && other.stargazers_count >= Math.max(100, repo.stargazers_count * 20));
  if (rival && looksAlike(rival.full_name, repo.full_name)) {
    return finding(shown, "uncertain", [repo, rival], full, [`Its name is almost the same as ${rival.full_name}, which has far more stars. It may be a copy or a misspelling`]);
  }
  if (refKey(ref) !== repo.full_name.toLowerCase()) return finding(shown, "likely", [repo], full, [`Shown as ${shown}, but GitHub now redirects that name here`]);
  const warnings = rival && sameName(rival.name, repo.name) ? [`A far more popular repo has the same name: ${rival.full_name}`] : [];
  // A misread letter usually lands on nothing, or on a repo that almost nobody uses.
  const fewUsers = repo.stargazers_count < 50;
  if (fewUsers) warnings.push("Almost nobody has starred it, so check the spelling against the reel");
  return finding(shown, isWrittenIn(ref, writtenText) && !fewUsers ? "confirmed" : "likely", [repo], full, warnings);
}

/** Looks up a name with no owner. The best this can be is "likely", because anyone can use the same name. */
export async function searchRepo(name: string, options: Options = {}): Promise<Finding> {
  const full = { fetchFn: options.fetchFn ?? fetch, now: options.now ?? new Date() };
  const found = await searchByName(name, full.fetchFn);
  const same = found.filter((repo) => sameName(repo.name, name));
  const [first, second] = same;
  const clearLeader = first && first.stargazers_count >= 500 && first.stargazers_count >= 10 * (second?.stargazers_count ?? 0);
  if (clearLeader) return finding(name, "likely", [first], full, ["Matched by name only. The owner was not shown"]);
  return finding(name, "uncertain", same.length > 0 ? same : found, full, ["Matched by name only. The owner was not shown"]);
}
