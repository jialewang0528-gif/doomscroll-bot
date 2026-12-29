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

/** A title written by a stranger, made safe to send in a DM: one line, nothing clickable, no hidden characters. */
export function replyTitle(title: string): string {
  const words = visible(title).split(/\s+/u).filter((word) => word && !word.includes("@") && !hasAddress(word));
  const letters = [...words.join(" ")];
  if (letters.length === 0) return "your reel";
  return letters.length <= 80 ? letters.join("") : `${letters.slice(0, 79).join("").trimEnd()}\u2026`;
}
