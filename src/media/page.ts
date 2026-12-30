import * as z from "zod";
import { Failure } from "./failure.ts";
import { fetchMedia, MAX_VIDEO_BYTES, readCapped, type Media } from "./fetch.ts";

/*
 * For a shared reel Meta passes on only a link. The post's public embed page, which Instagram offers so that other
 * websites can show it, has the video and every slide. It is asked for once per post, without a login, under our own
 * name, and only if the owner switched this on. A refusal is taken as the answer: there is no second way in.
 */
const USER_AGENT = "doomscroll-bot (+https://github.com/jialewang0528-gif/doomscroll-bot)";
const POST = /^https:\/\/www\.instagram\.com\/(reel|p)\/([\w-]{5,64})\/$/;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_SLIDES = 20;
/** For all slides together. With the page and the reader it stays under the server's five minutes. */
const DOWNLOAD_WITHIN_MS = 60_000;

export type Slide = { video: string | null; image: string | null; isVideo: boolean };
export type Post = { caption: string | null; slides: Slide[] };
type Options = { fetchFn?: typeof fetch; timeoutMs?: number };

const Node = z.object({ is_video: z.boolean().nullish(), video_url: z.string().nullish(), display_url: z.string().nullish() });
const Page = z.object({
  gql_data: z.object({
    shortcode_media: Node.extend({
      shortcode: z.string(),
      edge_media_to_caption: z.object({ edges: z.array(z.object({ node: z.object({ text: z.string() }) })) }).nullish(),
      // Cut before each is looked at, so that an endless list costs nothing.
      edge_sidecar_to_children: z.object({ edges: z.array(z.unknown()).transform((edges) => edges.slice(0, MAX_SLIDES)).pipe(z.array(z.object({ node: Node }))) }).nullish(),
    }),
  }),
});

/** Null means that Instagram does not show this post to strangers, or not in a form we know. */
export async function readPage(pageUrl: string, options: Options = {}): Promise<Post | null> {
  const { fetchFn = fetch, timeoutMs = 10_000 } = options;
  const [, section, code] = POST.exec(pageUrl) ?? [];
  if (!section || !code) return null;
  const html = await download(`https://www.instagram.com/${section}/${code}/embed/captioned/`, fetchFn, timeoutMs);
  const post = html === null ? null : postIn(html, code);
  if (html !== null && !post) console.warn("page_not_understood");
  return post;
}

async function download(url: string, fetchFn: typeof fetch, timeoutMs: number): Promise<string | null> {
  try {
    const response = await fetchFn(url, { redirect: "manual", headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
    if (response.ok && response.body) return (await readCapped(response.body, MAX_PAGE_BYTES)).toString("utf8");
    await response.body?.cancel();
    if (response.status < 500) {
      console.warn("page_refused", response.status);
      return null;
    }
  } catch (error) {
    if (error instanceof Failure) return null;
  }
  // Only a few tries. He is waiting, and the caption is already there.
  throw new Failure("page_unreachable", "again");
}

function postIn(html: string, code: string): Post | null {
  const parsed = Page.safeParse(contextIn(html));
  if (!parsed.success || parsed.data.gql_data.shortcode_media.shortcode !== code) return null;
  const media = parsed.data.gql_data.shortcode_media;
  const children = media.edge_sidecar_to_children?.edges.map((edge) => edge.node) ?? [];
  const slides = (children.length > 0 ? children : [media]).map((node) => (
    { video: node.video_url ?? null, image: node.display_url ?? null, isVideo: node.is_video === true }));
  return { caption: media.edge_media_to_caption?.edges[0]?.node.text ?? null, slides };
}

/** The page holds its data as JSON inside a JSON string. */
function contextIn(html: string): unknown {
  const name = '"contextJSON":';
  const from = html.indexOf(`${name}"`);
  if (from < 0) return null;
  const start = from + name.length;
  let end = start + 1;
  while (end < html.length && html[end] !== '"') end += html[end] === "\\" ? 2 : 1;
  try {
    return JSON.parse(JSON.parse(html.slice(start, end + 1)) as string);
  } catch {
    return null;
  }
}

/**
 * Downloads every slide in order, one after the other, so that a large post does not fill the memory. `incomplete` means
 * that a video is there only as its cover, or that a slide could not be had at all.
 */
export async function fetchPost({ slides }: Post, options: Options = {}): Promise<{ media: Media[]; incomplete: boolean }> {
  const { fetchFn = fetch } = options;
  const media: Media[] = [];
  const deadline = Date.now() + DOWNLOAD_WITHIN_MS;
  let incomplete = false;
  let room = MAX_VIDEO_BYTES;
  for (const { video, image, isVideo } of slides) {
    const get = (url: string | null) => fetchOrNull(url, { fetchFn, maxBytes: room, timeoutMs: Math.max(1, deadline - Date.now()) }, slides.length > 1);
    const whole = await get(video);
    const got = whole ?? (await get(image));
    if (!got || (isVideo && !whole)) incomplete = true;
    if (!got) continue;
    media.push(got);
    room -= got.bytes.length;
  }
  return { media, incomplete };
}

/** One slide that is refused or too large does not cost him the others. */
async function fetchOrNull(url: string | null, limits: Parameters<typeof fetchMedia>[1], hasOthers: boolean): Promise<Media | null> {
  if (!url) return null;
  try {
    return await fetchMedia(url, limits);
  } catch (error) {
    if (hasOthers && error instanceof Failure && error.retry === "never") return null;
    throw error;
  }
}
