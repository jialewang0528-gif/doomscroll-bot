/** Makes a stranger's text safe to store: Postgres rejects NUL, and JSON columns reject half of a surrogate pair. */
export function storable(text: string, maxLength: number): string {
  return text.replaceAll("\0", "").slice(0, maxLength).toWellFormed();
}

/** One spelling for characters that look the same, and none that cannot be seen. Lines and tabs stay. */
export function visible(text: string): string {
  return text.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\u2800]|(?![\n\t])\p{C}/gu, "");
}

/** Parts of file names that are not internet endings. */
const NOT_DOMAINS = new Set(["js", "jsx", "ts", "tsx", "json", "css", "html", "yaml", "yml", "toml", "txt", "cpp", "config", "test", "spec", "min", "lock", "env"]);

/** True for anything a phone or a shell could take as an address: a scheme, a dotted name or an IP. */
export function hasAddress(word: string): boolean {
  if (/:\/\/|\d\.\d+\.\d+\.\d/.test(word)) return true;
  const endings = word.matchAll(/(?<=[\p{L}\p{N}\p{M}_-])(?:\.|\u3002(?=[a-z]))\p{M}*(xn--[\w-]+|\p{L}[\p{L}\p{M}]+)/giu);
  return [...endings].some(([, ending]) => !NOT_DOMAINS.has(ending!.toLowerCase()));
}

/** Real sites of well-known products. If Instagram turns one of these names into a link, it leads to that product. */
const KNOWN_SITES = new Set([
  "claude.ai", "character.ai", "perplexity.ai", "copy.ai", "fast.ai", "cal.com", "monday.com", "make.com", "booking.com", "notion.so", "val.town", "bolt.new", "v0.dev", "lovable.dev", "n8n.io",
]);

/** By exact name, because .md is also an internet ending, and anyone can own a site called FREE-PRIZE.md. */
const KNOWN_FILES = new Set(["CLAUDE", "README", "AGENTS", "SKILL", "GEMINI", "MEMORY", "CONTRIBUTING", "CHANGELOG"].map((name) => `${name}.md`));

/** Names with a dot that are safe to show. */
export const isKnownName = (word: string) => KNOWN_SITES.has(word.toLowerCase()) || KNOWN_FILES.has(word);

/** Letters of scripts that are written without spaces, so a name can stand right next to them. */
const UNSPACED = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\u3001\u3008-\u301b`;
const WORD = new RegExp(`[^\\s${UNSPACED}]+`, "gu");

/** What may stay of one word: all of it, the name without its ending, or nothing. */
function withoutLink(word: string): string {
  if (word.includes("@")) return "";
  if (!hasAddress(word)) return word;
  const [, before, core, after] = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su.exec(word)!;
  if (isKnownName(core!)) return word;
  // "Krea.ai" is how a product is written, and "Krea" is still its name. "krea.ai" is how a link is written.
  const product = /^(\p{Lu}[\p{L}\p{N}-]*)\.\p{L}+$/u.exec(core!);
  return product ? `${before}${product[1]}${after}` : "";
}

/** A title written by a stranger, made safe to send in a DM: one line, nothing clickable, no hidden characters. */
export function replyTitle(title: string): string {
  const text = visible(title)
    .replace(WORD, withoutLink)
    // Between two such scripts there are no words to judge, so a dot that could join a name is taken out.
    .replace(new RegExp(`(?<=[${UNSPACED}])\\.(?=\\p{L})`, "gu"), " ")
    .replace(/\s+/gu, " ").trim();
  const letters = [...text];
  if (letters.length === 0) return "your reel";
  return letters.length <= 80 ? text : `${letters.slice(0, 79).join("").trimEnd()}\u2026`;
}
