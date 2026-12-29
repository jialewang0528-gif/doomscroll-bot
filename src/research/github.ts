import * as z from "zod";
import { config } from "../config.ts";
import { Failure, guarded, httpFailure } from "../media/failure.ts";
import type { Research } from "../types.ts";
import { storable } from "../analyze/text.ts";
import { isWrittenIn, nearName, nearNameTerms, nearOwner, parseRepo, refKey, sameName, type RepoRef } from "./repo-ref.ts";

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

/** Most-starred first. Names are reduced to plain characters and quoted, so they cannot add search operators. */
async function searchByName(names: string[], fetchFn: typeof fetch): Promise<Repo[]> {
  const terms = names.map((name) => name.replace(/[^\w. -]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100)).filter((term) => /[a-z\d]/i.test(term));
  if (terms.length === 0) return [];
  const query = new URLSearchParams({ q: `${terms.map((term) => `"${term}"`).join(" OR ")} in:name`, sort: "stars", order: "desc", per_page: "50" });
  const result = await github(`/search/repositories?${query}`, SearchResult, fetchFn);
  return (result?.items ?? []).toSorted((a, b) => b.stargazers_count - a.stargazers_count);
}

/** Repos with this name, or one that is easily mistaken for it. Both searches run at once, so the second costs no time. */
async function searchAround(name: string, fetchFn: typeof fetch): Promise<Repo[]> {
  const found = await Promise.all([searchByName([name], fetchFn), searchByName(nearNameTerms(name), fetchFn)]);
  return found.flat().filter((repo) => sameName(repo.name, name) || nearName(repo.name, name))
    .toSorted((a, b) => b.stargazers_count - a.stargazers_count)
    .filter((repo, i, all) => all.findIndex((other) => other.full_name === repo.full_name) === i);
}

function ago(iso: string, now: Date): string {
  const days = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / DAY_MS));
  if (days === 0) return "today";
  if (days < 60) return `${days} day${days === 1 ? "" : "s"} ago`;
  if (days < 730) return `${Math.floor(days / 30)} months ago`;
  return `${Math.floor(days / 365.25)} years ago`;
}

const ageInDays = (repo: Repo, now: Date) => Math.max(1, (now.getTime() - Date.parse(repo.created_at)) / DAY_MS);

/** Copies of famous repos are nearly always new or hardly used. So are honest new projects, so this only states it. */
function newOrLittleUsed(repo: Repo, now: Date): string[] {
  const isNew = ageInDays(repo, now) < 90;
  const [created, stars] = [`created ${ago(repo.created_at, now)}`, `${repo.stargazers_count} stars`];
  if (repo.stargazers_count < 1000) return [isNew ? `New and little used: ${created}, ${stars}` : `Little used: ${stars}`];
  return isNew ? [`New: ${created}`] : [];
}

/** Plain facts only. It never says a repo is safe. */
function signalsFor(repo: Repo, ownerCreatedAt: string | null, now: Date): string[] {
  const ageDays = ageInDays(repo, now);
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
 * "confirmed" needs the exact owner/name written there, a repo that is neither new nor little used, and no famous
 * repo with nearly the same name. It means "this is the repo the reel shows", not that the repo is good.
 */
export async function lookUpRepo(ref: RepoRef, writtenText: string, options: Options = {}): Promise<Finding> {
  const full = { fetchFn: options.fetchFn ?? fetch, now: options.now ?? new Date() };
  const shown = `${ref.owner}/${ref.name}`;
  const repo = await getRepo(ref, full.fetchFn);
  if (!repo) {
    return finding(shown, "uncertain", await searchAround(ref.name, full.fetchFn), full, [`${shown} does not exist on GitHub. This one only has a similar name`]);
  }
  const popular = repo.stargazers_count < 5000 ? await searchAround(ref.name, full.fetchFn) : [];
  const rivals = popular.filter((other) => other.full_name !== repo.full_name && other.stargazers_count >= Math.max(100, repo.stargazers_count * 20));
  const original = rivals.find((other) => nearOwner(other.owner.login, repo.owner.login));
  if (original) {
    return finding(shown, "uncertain", [repo, original], full, [`Its name is almost the same as ${original.full_name}, which has far more stars. Check which one the reel means`]);
  }
  if (refKey(ref) !== repo.full_name.toLowerCase()) return finding(shown, "likely", [repo], full, [`Shown as ${shown}, but GitHub now redirects that name here`]);
  const near = rivals.find((other) => nearName(other.name, repo.name));
  const same = rivals.find((other) => sameName(other.name, repo.name));
  const doubts = [...newOrLittleUsed(repo, full.now), ...(near ? [`Check the spelling: ${near.full_name} is far more popular`] : [])];
  const notes = same ? [`A far more popular repo has the same name: ${same.full_name}`] : [];
  return finding(shown, isWrittenIn(ref, writtenText) && doubts.length === 0 ? "confirmed" : "likely", [repo], full, [...doubts, ...notes]);
}

/** Looks up a name with no owner. The best this can be is "likely", because anyone can use the same name. */
export async function searchRepo(name: string, options: Options = {}): Promise<Finding> {
  const full = { fetchFn: options.fetchFn ?? fetch, now: options.now ?? new Date() };
  const found = await searchByName([name], full.fetchFn);
  const same = found.filter((repo) => sameName(repo.name, name));
  const [first, second] = same;
  const clearLeader = first && first.stargazers_count >= 500 && first.stargazers_count >= 10 * (second?.stargazers_count ?? 0);
  if (clearLeader) return finding(name, "likely", [first], full, ["Matched by name only. The owner was not shown"]);
  return finding(name, "uncertain", same.length > 0 ? same : found, full, ["Matched by name only. The owner was not shown"]);
}
