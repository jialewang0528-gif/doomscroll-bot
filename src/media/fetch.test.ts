import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, test, vi } from "vitest";
import { classifyUrl, fetchMedia } from "./fetch.ts";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(32)]);
const OK_URL = "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1";
const reply = (body: BodyInit | null, type: string, status = 200, headers = {}) =>
  new Response(body, { status, headers: { "content-type": type, ...headers } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe("which URLs may be fetched", () => {
  test.each([
    OK_URL,
    "https://scontent-lga3-1.cdninstagram.com/v/t.mp4",
    "https://video.xx.fbcdn.net/v.mp4",
    "https://LOOKASIDE.FBSBX.COM/x",
    "https://lookaside.fbsbx.com:443/x",
  ])("allows %s", (url) => expect(classifyUrl(url)).toBe("media"));

  test.each([
    "http://lookaside.fbsbx.com/x",
    "https://lookaside.fbsbx.com:8443/x",
    "https://lookaside.fbsbx.com./x",
    "https://lookaside.fbsbx.com.evil.com/x",
    "https://evil.lookaside.fbsbx.com/x",
    "https://fbsbx.com/x",
    "https://evilfbcdn.net/x",
    "https://fbcdn.net/x",
    "https://.fbcdn.net/x",
    "https://fbcdn.net.evil.com/x",
    "https://a.fbcdn.net./x",
    "https://evilcdninstagram.com/x",
    "https://user:pass@lookaside.fbsbx.com/x",
    "https://user@lookaside.fbsbx.com/x",
    "https://lookaside.fbsbx.com@evil.com/x",
    "https://evil.com\\@lookaside.fbsbx.com/x",
    "https://evil.com#@lookaside.fbsbx.com",
    "https://evil.com/?lookaside.fbsbx.com",
    "https://127.0.0.1/x",
    "https://2130706433/x",
    "https://0x7f000001/x",
    "https://0177.0.0.1/x",
    "https://[::1]/x",
    "https://[::ffff:169.254.169.254]/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "https://lookaside.fbsbx.c\u043em/x",
    "https://a.fbcdn\u3002net.evil.com/x",
    "file:///etc/passwd",
    "ftp://lookaside.fbsbx.com/x",
    "data:video/mp4;base64,AAAA",
    "javascript:alert(1)",
    "//lookaside.fbsbx.com/x",
    "",
    "not a url",
  ])("blocks %s and never requests it", async (url) => {
    const fetchFn = vi.fn<typeof fetch>();
    expect(classifyUrl(url)).toBe("blocked");
    await expect(fetchMedia(url, { fetchFn })).rejects.toMatchObject({ retry: "never" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test.each(["https://www.instagram.com/reel/abc/", "https://instagram.com/p/x", "http://instagram.com/reel/x", "https://instagr.am/p/x"])(
    "treats %s as a page and never requests it",
    async (url) => {
      const fetchFn = vi.fn<typeof fetch>();
      expect(await fetchMedia(url, { fetchFn })).toEqual({ kind: "page" });
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
});

describe("redirects", () => {
  test.each([
    "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/latest/meta-data",
    "http://lookaside.fbsbx.com/x",
    "https://evilfbcdn.net/x",
    "//evil.com/x",
    "file:///etc/passwd",
  ])("does not follow to %s", async (location) => {
    const fetchFn = vi.fn<typeof fetch>(async () => redirect(location));
    await expect(fetchMedia(OK_URL, { fetchFn })).rejects.toMatchObject({ message: "media_blocked_url" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test("follows an allowed one, always in manual mode", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(redirect("https://video.xx.fbcdn.net/v.mp4"))
      .mockResolvedValueOnce(reply(MP4, "video/mp4"));
    expect(await fetchMedia(OK_URL, { fetchFn })).toMatchObject({ kind: "media", type: "video/mp4" });
    for (const [, init] of fetchFn.mock.calls) expect(init?.redirect).toBe("manual");
  });

  test("to instagram.com means page only", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => redirect("https://www.instagram.com/reel/abc/"));
    expect(await fetchMedia(OK_URL, { fetchFn })).toEqual({ kind: "page" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test("stops after three", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => redirect(OK_URL));
    await expect(fetchMedia(OK_URL, { fetchFn })).rejects.toMatchObject({ message: "media_too_many_redirects" });
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });
});

describe("limits", () => {
  test("an endless body is cut off at the cap", async () => {
    let sent = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { sent += 1000; controller.enqueue(new Uint8Array(1000)); },
      cancel() { cancelled = true; },
    });
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply(endless, "video/mp4"), maxBytes: 10_000 }))
      .rejects.toMatchObject({ message: "video_too_large", retry: "never" });
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(13_000);
  });

  test("a small Content-Length does not hide a large body", async () => {
    const body = Buffer.concat([MP4, Buffer.alloc(5000)]);
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply(body, "video/mp4", 200, { "content-length": "10" }), maxBytes: 1000 }))
      .rejects.toMatchObject({ message: "video_too_large" });
  });

  test("a body that never finishes is stopped by the total time cap", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "video/mp4" });
      response.write(MP4);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const started = Date.now();
    await expect(fetchMedia(OK_URL, { fetchFn: (_url, init) => fetch(local, init), timeoutMs: 200 }))
      .rejects.toMatchObject({ message: "media_timeout", retry: "wait" });
    expect(Date.now() - started).toBeLessThan(3000);
    server.closeAllConnections();
    server.close();
  });
});

describe("what the response is", () => {
  test("HTML is a page, and its body is not read", async () => {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { reads++; c.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 });
    expect(await fetchMedia(OK_URL, { fetchFn: async () => reply(body, "text/html; charset=utf-8") })).toEqual({ kind: "page" });
    expect(reads).toBe(0);
  });

  test("HTML bytes labelled as video are rejected", async () => {
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply("<html>login</html>", "video/mp4") }))
      .rejects.toMatchObject({ message: "media_not_recognized" });
  });

  test("video bytes labelled as an image are rejected", async () => {
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply(MP4, "image/png") })).rejects.toMatchObject({ retry: "never" });
  });

  test("images and unlabelled mp4 are accepted", async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
    expect(await fetchMedia(OK_URL, { fetchFn: async () => reply(jpeg, "image/jpeg") })).toMatchObject({ type: "image/jpeg" });
    expect(await fetchMedia(OK_URL, { fetchFn: async () => reply(MP4, "application/octet-stream") })).toMatchObject({ type: "video/mp4" });
  });

  test.each([[403, "never"], [404, "never"], [410, "never"], [429, "wait"], [500, "wait"], [503, "wait"]])(
    "HTTP %i is retried: %s",
    async (status, retry) => {
      await expect(fetchMedia(OK_URL, { fetchFn: async () => reply("x", "text/plain", status) })).rejects.toMatchObject({ retry });
    },
  );

  test("a network error becomes a code with no URL in it", async () => {
    const fetchFn = async () => { throw new TypeError(`fetch failed ${OK_URL}`); };
    const error = await fetchMedia(OK_URL, { fetchFn }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: "media_unreachable", retry: "wait" });
    expect(String((error as Error).stack)).not.toContain("asset_id");
  });
});
