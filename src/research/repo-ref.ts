export type RepoRef = { owner: string; name: string };

const OWNER = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const NAME = /^[\w.-]{1,100}$/;

/** ASCII only, so a lookalike letter from another alphabet never passes as the real name. */
function makeRef(owner: string, rawName: string): RepoRef | null {
  const name = rawName.replace(/\.+$/, "").replace(/\.git$/i, "");
  return OWNER.test(owner) && NAME.test(name) && !/^\.*$/.test(name) ? { owner, name } : null;
}

/** "github.com/acme/to..." is a name cut short, and "acme/to" may be somebody else's repo. */
const CUT_SHORT = /(?:\.{2,}|\u2026)$/;

/** Reads "owner/repo", alone or in a github.com URL. Any other host gives null. */
export function parseRepo(text: string | null): RepoRef | null {
  const match = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([^/\s?#]+)\/([^/\s?#]+)(?:[/?#]\S*)?$/i.exec(text?.trim() ?? "");
  if (!match || match[1]!.includes(".") || CUT_SHORT.test(match[2]!)) return null;
  return makeRef(match[1]!, match[2]!);
}

/** Every github.com repo URL written out in a text. */
export function repoUrlsIn(text: string): RepoRef[] {
  const urls = /(?<![\p{L}\p{N}@./_-])(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z\d-]+)\/([\w.-]+\u2026?)(?![\p{L}\p{N}\p{M}_-])/giu;
  return [...text.matchAll(urls)].flatMap(([, owner, name]) => (CUT_SHORT.test(name!) ? [] : (makeRef(owner!, name!) ?? [])));
}

export const refKey = (ref: RepoRef) => `${ref.owner}/${ref.name}`.toLowerCase();

const GITHUB_ON_SCREEN = /\bgithub\b|\bgit clone\b|\bgh repo\b|\bpull requests\b/i;
/** Other places name things "owner/name" too, and there it can belong to somebody else. */
const OTHER_REGISTRY = /docker|podman|hugging ?face|\bhf\b|ollama|\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b|\bbunx?\b|gitlab|bitbucket/i;

/**
 * True only if exactly this owner/name is written in the text as a GitHub repo: as a github.com URL, or bare
 * while GitHub is on screen. Part of a longer name does not count.
 */
export function isWrittenIn(ref: RepoRef, text: string): boolean {
  if (repoUrlsIn(text).some((found) => refKey(found) === refKey(ref))) return true;
  if (!GITHUB_ON_SCREEN.test(text)) return false;
  // A dot is the only character in such a name with a meaning of its own. An escaped hyphen is an error here.
  const [owner, name] = [ref.owner, ref.name].map((part) => part.replaceAll(".", "\\."));
  const bare = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}@./_-])${owner} ?/ ?${name}(?:\\.git)?(?![\\p{L}\\p{N}\\p{M}/_\\u2026-]|\\.[\\p{L}\\p{N}.])`, "iu");
  return text.split("\n").some((line) => bare.test(line) && !OTHER_REGISTRY.test(line));
}

const plain = (name: string) => name.toLowerCase().replace(/[-_. ]/g, "");
export const sameName = (a: string, b: string) => plain(a) === plain(b);

/** Letters added, dropped, changed or swapped to get from one name to the other. */
function typosBetween(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const changed = rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? rows[i - 2]![j - 2]! + 1 : Infinity;
      row.push(Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, changed, swapped));
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

/** Characters that look the same on a screen become the same. */
const shape = (name: string) => plain(name).replace(/0/g, "o").replace(/[1i|]/g, "l").replace(/5/g, "s").replace(/rn/g, "m").replace(/vv/g, "w");

/** Close enough to be mistaken for each other. Short names are always close to something, so they never count. */
function alike(a: string, b: string): boolean {
  const shorter = Math.min(a.length, b.length);
  return shape(a) === shape(b) || (shorter >= 5 && typosBetween(shape(a), shape(b)) <= (shorter >= 10 ? 2 : 1));
}

export const nearName = (a: string, b: string) => !sameName(a, b) && alike(plain(a), plain(b));

/** Also "anthropic-ai" for "anthropics": the same name with a common ending. */
export function nearOwner(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return false;
  const stem = (owner: string) => owner.toLowerCase().replace(/[-_]?(?:ai|hq|labs?|inc|io|dev|team|official|org|app|js|s)$/, "");
  return alike(plain(a), plain(b)) || alike(stem(a), stem(b));
}

/**
 * What to search for to find the name that this one may be a misspelling of. GitHub matches the start of words, so
 * the first half finds typos in the second half, and swapping each early pair of letters undoes a swap there.
 */
export function nearNameTerms(name: string): string[] {
  const letters = name.toLowerCase();
  const start = letters.slice(0, Math.max(4, Math.ceil(letters.length / 2)));
  const swaps = Array.from({ length: Math.min(5, start.length - 1) }, (_, i) => start.slice(0, i) + start[i + 1]! + start[i]! + start.slice(i + 2));
  return [...new Set([start, ...swaps])].slice(0, 6);
}
