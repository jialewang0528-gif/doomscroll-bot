import { Failure, guarded, httpFailure } from "./failure.ts";

const EXACT_HOSTS = ["lookaside.fbsbx.com"];
const HOST_SUFFIXES = [".cdninstagram.com", ".fbcdn.net"];
/** No empty label, so "a..fbcdn.net" and ".fbcdn.net" are not names under Meta's domain. */
const HOST_LABELS = /^[a-z\d-]+(\.[a-z\d-]+)+$/;
const PAGE_HOSTS = ["instagram.com", "instagr.am"];
const MAX_REDIRECTS = 3;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export type MediaType = "video/mp4" | "video/mov" | "image/jpeg" | "image/png" | "image/webp" | "image/heic";
export type Media = { bytes: Buffer; type: MediaType };
type Options = { fetchFn?: typeof fetch; maxBytes?: number; timeoutMs?: number };

/** "page" means Instagram's website, which we never request. */
export function classifyUrl(raw: string): "media" | "page" | "blocked" {
  if (!URL.canParse(raw)) return "blocked";
  const url = new URL(raw);
  const host = url.hostname;
  if (PAGE_HOSTS.some((page) => host === page || host.endsWith(`.${page}`))) return "page";
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return "blocked";
  const allowed = EXACT_HOSTS.includes(host) || (HOST_LABELS.test(host) && HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)));
  return allowed ? "media" : "blocked";
}

function typeFromBytes(bytes: Buffer): MediaType | null {
  const ascii = (from: number, to: number) => bytes.toString("latin1", from, to);
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (["heic", "heix", "mif1", "msf1"].includes(brand)) return "image/heic";
    if (brand.startsWith("avi")) return null;
    return brand === "qt  " ? "video/mov" : "video/mp4";
  }
  if (bytes.length > 3 && bytes.readUIntBE(0, 3) === 0xffd8ff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** The header and the bytes must agree. "octet-stream" says nothing, so the bytes decide alone. */
function mediaType(header: string, bytes: Buffer): MediaType | null {
  const type = typeFromBytes(bytes);
  if (!type) return null;
  const agrees = header === "application/octet-stream" || header.split("/")[0] === type.split("/")[0];
  return agrees ? type : null;
}

/** Counts real bytes. Content-Length is ignored because the sender can lie. */
export async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, total);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Failure("video_too_large", "never");
    }
    chunks.push(value);
  }
}

async function readResponse(response: Response, maxBytes: number): Promise<Media | null> {
  const header = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (header === "text/html" || header === "application/xhtml+xml") {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) throw new Failure("media_empty", "again");
  const bytes = await readCapped(response.body, maxBytes);
  const type = mediaType(header, bytes);
  if (!type) throw new Failure("media_not_recognized", "never");
  return { bytes, type };
}

/** Downloads from an untrusted URL. Every hop is checked before it is requested. Null means it is only a web page. */
export async function fetchMedia(sourceUrl: string, options: Options = {}): Promise<Media | null> {
  const { fetchFn = fetch, maxBytes = MAX_VIDEO_BYTES, timeoutMs = 60_000 } = options;
  return guarded("media", async () => {
    const signal = AbortSignal.timeout(timeoutMs);
    let url = sourceUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const verdict = classifyUrl(url);
      if (verdict === "page") return null;
      if (verdict === "blocked") throw new Failure("media_blocked_url", "never");
      const response = await fetchFn(url, { redirect: "manual", signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (!location || !URL.canParse(location, url)) throw new Failure("media_bad_redirect", "never");
        url = new URL(location, url).href;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw httpFailure("media", response.status);
      }
      return readResponse(response, maxBytes);
    }
    throw new Failure("media_too_many_redirects", "never");
  });
}
