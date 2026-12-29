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
  const [owner, name] = [ref.owner, ref.name].map((part) => part.replace(/[.-]/g, "\\$&"));
  const bare = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}@./_-])${owner} ?/ ?${name}(?:\\.git)?(?![\\p{L}\\p{N}\\p{M}/_\\u2026-]|\\.[\\p{L}\\p{N}.])`, "iu");
  return text.split("\n").some((line) => bare.test(line) && !OTHER_REGISTRY.test(line));
}

const plain = (name: string) => name.toLowerCase().replace(/[-_. ]/g, "");
export const sameName = (a: string, b: string) => plain(a) === plain(b);

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}

/** Two different owner/names that a person, or a video reader, could mistake for each other. */
export function looksAlike(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return false;
  const shape = (name: string) => plain(name).replace(/0/g, "o").replace(/[1i|]/g, "l").replace(/5/g, "s").replace(/rn/g, "m").replace(/vv/g, "w");
  const typos = Math.min(a.length, b.length) >= 12 ? 2 : 1;
  return editDistance(shape(a), shape(b)) <= typos;
}
