/** Makes a stranger's text safe to store: Postgres rejects NUL, and JSON columns reject half of a surrogate pair. */
export function storable(text: string, maxLength: number): string {
  return text.replaceAll("\0", "").slice(0, maxLength).toWellFormed();
}

const NOT_DOMAINS = new Set(["js", "jsx", "ts", "tsx", "json", "css", "html", "yaml", "yml", "txt", "cpp"]);

function looksLikeLinkOrMention(word: string): boolean {
  if (/@|:\/\//u.test(word)) return true;
  const endings = word.matchAll(/(?<=[\p{L}\p{N}\p{M}_-])(?:\.|\u3002(?=[a-z]))(xn--[\w-]+|\p{L}[\p{L}\p{M}]+)/giu);
  return [...endings].some(([, ending]) => !NOT_DOMAINS.has(ending!.toLowerCase()));
}

/** A title written by a stranger, made safe to send in a DM: one line, nothing clickable, no hidden characters. */
export function replyTitle(title: string): string {
  const words = title
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .replace(/\p{C}/gu, "")
    .split(" ")
    .filter((word) => word && !looksLikeLinkOrMention(word));
  const letters = [...words.join(" ")];
  if (letters.length === 0) return "your reel";
  return letters.length <= 80 ? letters.join("") : `${letters.slice(0, 79).join("").trimEnd()}\u2026`;
}
