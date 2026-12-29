import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import * as fc from "fast-check";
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
    "https://evil..fbcdn.net/x",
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
      expect(await fetchMedia(url, { fetchFn })).toBeNull();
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
    expect(await fetchMedia(OK_URL, { fetchFn })).toMatchObject({ type: "video/mp4" });
    for (const [, init] of fetchFn.mock.calls) expect(init?.redirect).toBe("manual");
  });

  test("to instagram.com means page only", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => redirect("https://www.instagram.com/reel/abc/"));
    expect(await fetchMedia(OK_URL, { fetchFn })).toBeNull();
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
    expect(await fetchMedia(OK_URL, { fetchFn: async () => reply(body, "text/html; charset=utf-8") })).toBeNull();
    expect(reads).toBe(0);
  });

  test("HTML bytes labelled as video are rejected", async () => {
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply("<html>login</html>", "video/mp4") }))
      .rejects.toMatchObject({ message: "media_not_recognized" });
  });

  test("video bytes labelled as an image are rejected", async () => {
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply(MP4, "image/png") })).rejects.toMatchObject({ retry: "never" });
  });

  test.each([
    ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
    ["image/png", Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), "image/png"],
    ["image/webp", Buffer.from("RIFF1234WEBP"), "image/webp"],
    ["video/quicktime", Buffer.from("1234ftypqt  "), "video/mov"],
    ["application/octet-stream", MP4, "video/mp4"],
  ])("%s with matching bytes is accepted", async (header, bytes, type) => {
    expect(await fetchMedia(OK_URL, { fetchFn: async () => reply(bytes, header) })).toMatchObject({ type });
  });

  test("an empty answer is a failure", async () => {
    await expect(fetchMedia(OK_URL, { fetchFn: async () => reply(null, "video/mp4") })).rejects.toMatchObject({ message: "media_empty" });
  });

  test.each([[200, "text/html", {}], [302, "text/plain", { location: "https://evil.com" }], [500, "text/plain", {}]])(
    "a body we do not want (HTTP %i) is closed, not left open",
    async (status, type, headers) => {
      const cancel = vi.fn();
      await fetchMedia(OK_URL, { fetchFn: async () => reply(new ReadableStream({ cancel }), type, status, headers) }).catch(() => {});
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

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

describe("fuzzing the allowlist", () => {
  /** Written differently from the code on purpose: it compares whole labels, read from the right. */
  function mayBeRequested(raw: string): boolean {
    const { protocol, username, password, port, hostname } = new URL(raw);
    const labels = hostname.split(".");
    const parent = labels.slice(-2).join(".");
    const allowed = hostname === "lookaside.fbsbx.com" || (["fbcdn.net", "cdninstagram.com"].includes(parent) && labels.length > 2 && !labels.includes(""));
    return protocol === "https:" && !username && !password && !port && allowed;
  }
  const part = fc.constantFrom(
    "https://", "http://", "HTTPS:", "//", "/", "\\", "@", ":", ":443", ":80", ".", "..", "%2e", "%00", "#", "?", " ", "\t", "\n", "\u3002", "\uff0e", "\u200b", "\u00ad",
    "lookaside.fbsbx.com", "fbcdn.net", "cdninstagram.com", "video", "evil", "evil.com", "instagram.com", "127.0.0.1", "[::1]", "0x7f.1", "2130706433", "169.254.169.254", "user", "xn--", "\u0430",
  );
  const url = fc.oneof(
    fc.array(fc.oneof(part, fc.string({ maxLength: 3 })), { maxLength: 9 }).map((parts) => parts.join("")),
    fc.array(part, { maxLength: 6 }).map((parts) => `https://${parts.join("")}`),
    fc.array(part, { maxLength: 4 }).map((parts) => `https://${parts.join("")}.fbcdn.net/v.mp4`),
    fc.webUrl(),
  );

  test("nothing outside the list is ever called media", async () => {
    let allowed = 0;
    await fc.assert(fc.property(url, (raw) => {
      if (classifyUrl(raw) !== "media") return true;
      allowed++;
      return mayBeRequested(raw);
    }), { numRuns: 50_000 });
    expect(allowed).toBeGreaterThan(100);
  });

  test("no chain of redirects reaches a host outside the list", async () => {
    await fc.assert(fc.asyncProperty(url, fc.array(fc.oneof(url, fc.constant(OK_URL)), { maxLength: 6 }), async (first, hops) => {
      const requested: string[] = [];
      const rest = [...hops];
      const fetchFn: typeof fetch = async (input) => {
        requested.push(String(input));
        const location = rest.shift();
        // A header cannot hold every character, and then there is no redirect to follow.
        try { return location === undefined ? reply(MP4, "video/mp4") : redirect(location); } catch { return reply(MP4, "video/mp4"); }
      };
      await fetchMedia(first, { fetchFn }).catch((error: unknown) => expect(error).toMatchObject({ name: "Failure", retry: "never" }));
      return requested.length <= 4 && requested.every(mayBeRequested);
    }), { numRuns: 5000 });
  });
});
