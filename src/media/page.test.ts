import { describe, expect, test, vi } from "vitest";
import { fetchPost, readPage, type Slide } from "./page.ts";

const URL_ = "https://www.instagram.com/reel/ABC12345/";
const media = (fields: object) => ({ shortcode: "ABC12345", is_video: false, display_url: "https://a.cdninstagram.com/c.jpg", ...fields });
const html = (value: unknown) => `<html>{"contextJSON":${JSON.stringify(JSON.stringify(value))},"b":2}</html>`;
const page = (fields: object = {}) => html({ gql_data: { shortcode_media: media(fields) } });
const answers = (body: string | (() => Response), status = 200) => vi.fn<typeof fetch>(async () => (typeof body === "string" ? new Response(body, { status }) : body()));

describe("a post's public page", () => {
  test("is asked for once, under our own name, with nothing that could belong to an account", async () => {
    const fetchFn = answers(page({ is_video: true, video_url: "https://a.cdninstagram.com/v.mp4", edge_media_to_caption: { edges: [{ node: { text: "Say \"hi\" \\ \u{1F600}\nmore" } }] } }));
    expect(await readPage(URL_, { fetchFn })).toEqual({ caption: "Say \"hi\" \\ \u{1F600}\nmore", slides: [{ video: "https://a.cdninstagram.com/v.mp4", image: "https://a.cdninstagram.com/c.jpg", isVideo: true }] });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://www.instagram.com/reel/ABC12345/embed/captioned/");
    expect(init).toMatchObject({ redirect: "manual", headers: { "user-agent": expect.stringMatching(/^doomscroll-bot/) } });
    expect(Object.keys(init!.headers!)).toEqual(["user-agent"]);
  });

  test("lists every slide in order, at most twenty", async () => {
    const edges = Array.from({ length: 25 }, (_, i) => ({ node: { is_video: i === 1, display_url: `https://a.cdninstagram.com/${i}.jpg`, ...(i === 1 && { video_url: "https://a.cdninstagram.com/1.mp4" }) } }));
    const post = await readPage(URL_, { fetchFn: answers(page({ edge_sidecar_to_children: { edges } })) });
    expect(post!.slides).toHaveLength(20);
    expect(post!.slides.map(({ image }) => image)).toEqual(edges.slice(0, 20).map(({ node }) => node.display_url));
    expect(post!.slides[1]!.video).toBe("https://a.cdninstagram.com/1.mp4");
  });

  test.each(["https://www.instagram.com/reel/ABC12345", "https://www.instagram.com/reel/../x/", "https://www.instagram.com.evil.com/reel/ABC12345/", "http://www.instagram.com/reel/ABC12345/", "https://www.instagram.com/stories/ABC12345/", "https://a.cdninstagram.com/reel/ABC12345/"])(
    "%s is not a post, and nothing is asked", async (url) => {
      const fetchFn = answers(page());
      expect(await readPage(url, { fetchFn })).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

  test.each([301, 302, 401, 403, 404, 429])("a refusal with %i is final, and no other way is tried", async (status) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchFn = answers(() => new Response(null, { status, headers: { location: "https://www.instagram.com/accounts/login/" } }));
    expect(await readPage(URL_, { fetchFn })).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("page_refused", status);
    warn.mockRestore();
  });

  test("a server that is down or silent is tried a few times only", async () => {
    await expect(readPage(URL_, { fetchFn: answers("", 503) })).rejects.toMatchObject({ message: "page_unreachable", retry: "again" });
    await expect(readPage(URL_, { fetchFn: async () => { throw new TypeError("fetch failed https://secret"); } })).rejects.toMatchObject({ message: "page_unreachable", retry: "again" });
  });

  test.each([
    ["no data", "<html>Log in</html>"], ["cut off", page().slice(0, 60)], ["cut off after a backslash", '{"contextJSON":"\\'], ["not JSON", '{"contextJSON":"{oops"}'],
    ["empty data", html({ gql_data: null })], ["a different post", page({ shortcode: "OTHER123" })], ["a wrong shape", page({ is_video: "yes" })], ["too large", "x".repeat(4 * 1024 * 1024 + 1)],
  ])("a page with %s counts as showing nothing", async (_name, body) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readPage(URL_, { fetchFn: answers(body) })).toBeNull();
    vi.restoreAllMocks();
  });
});

describe("the slides", () => {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1]);
  const mp4 = (bytes = 32) => { const data = new Uint8Array(bytes); data.set([0, 0, 0, 24, ...new TextEncoder().encode("ftypisom")]); return data; };
  const files = (videoBytes = 32) => vi.fn<typeof fetch>(async (url) => (String(url).endsWith(".mp4")
    ? new Response(mp4(videoBytes), { headers: { "content-type": "video/mp4" } }) : new Response(JPEG, { headers: { "content-type": "image/jpeg" } })));
  const at = (name: string) => `https://a.cdninstagram.com/${name}`;
  const picture: Slide = { video: null, image: at("p.jpg"), isVideo: false };
  const video: Slide = { video: at("v.mp4"), image: at("cover.jpg"), isVideo: true };
  const types = async (slides: Slide[], fetchFn = files()) => { const { media, incomplete } = await fetchPost({ caption: null, slides }, { fetchFn }); return [media.map(({ type }) => type), incomplete]; };

  test("come in order, videos as videos", async () => {
    expect(await types([video])).toEqual([["video/mp4"], false]);
    expect(await types([picture, video, picture])).toEqual([["image/jpeg", "video/mp4", "image/jpeg"], false]);
  });

  test("a video that Instagram keeps to its app is replaced by its cover, and that is said", async () => {
    expect(await types([{ ...video, video: null }])).toEqual([["image/jpeg"], true]);
    expect(await types([picture, { ...video, video: null }])).toEqual([["image/jpeg", "image/jpeg"], true]);
  });

  test("large videos stay videos, until together they would pass the limit for one", async () => {
    const large = files(40 * 1024 * 1024);
    expect(await types([video, video, video], large)).toEqual([["video/mp4", "video/mp4", "image/jpeg"], true]);
  });

  test("a slide that is refused does not cost him the others, but the only one has to say why", async () => {
    const some = vi.fn<typeof fetch>(async (url) => (String(url).endsWith("gone.jpg") ? new Response(null, { status: 403 }) : files()(url)));
    const gone: Slide = { video: null, image: at("gone.jpg"), isVideo: false };
    expect(await types([picture, gone, picture], some)).toEqual([["image/jpeg", "image/jpeg"], true]);
    await expect(types([gone], some)).rejects.toMatchObject({ message: "media_http_403" });
  });

  test("addresses in the page are not trusted: only Meta's media hosts are ever asked", async () => {
    const fetchFn = files();
    const picture = { video: null, image: at("p.jpg"), isVideo: false };
    expect((await fetchPost({ caption: null, slides: [picture, { ...picture, image: "https://evil.com/x.jpg" }] }, { fetchFn })).media).toHaveLength(1);
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([at("p.jpg")]);
    fetchFn.mockClear();
    for (const url of ["https://evil.com/v.mp4", "http://169.254.169.254/", "https://a.cdninstagram.com.evil.com/x.jpg"]) {
      await expect(fetchPost({ caption: null, slides: [{ video: null, image: url, isVideo: false }] }, { fetchFn })).rejects.toMatchObject({ message: "media_blocked_url" });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
