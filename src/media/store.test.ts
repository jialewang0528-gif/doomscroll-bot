import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { deleteVideo, loadVideo, saveVideo, videoPath } from "./store.ts";

const calls: { url: string; init: RequestInit | undefined }[] = [];
let respond: (url: string) => Response;

beforeEach(() => {
  calls.length = 0;
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_teststore_fake");
  vi.stubEnv("VERCEL_BLOB_RETRIES", "0");
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond(String(input));
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

test("a video is stored privately, at a path the run can work out again", async () => {
  respond = () => Response.json({ url: "x", downloadUrl: "x", pathname: "x", contentType: "video/mp4", contentDisposition: "", etag: "e" });
  const bytes = Buffer.alloc(600 * 1024, "video");
  await saveVideo(videoPath("item", 2), { bytes, type: "video/mp4" });
  // A stream, so that fetch does not hold a second copy of a large video.
  expect(calls[0]!.init?.body).toBeInstanceOf(ReadableStream);
  expect(Buffer.compare(Buffer.from(await new Response(calls[0]!.init!.body).arrayBuffer()), bytes)).toBe(0);
  const headers = new Headers(calls[0]!.init?.headers);
  expect(calls[0]!.url).toContain(encodeURIComponent("reels/item/2"));
  expect(headers.get("x-vercel-blob-access")).toBe("private");
  expect(headers.get("x-add-random-suffix")).not.toBe("1");
  expect(headers.get("x-content-type")).toBe("video/mp4");
  expect(headers.get("x-cache-control-max-age")).toBe("60");
  expect(headers.get("x-allow-overwrite")).toBe("1");
  expect(headers.get("x-ttl-days")).toBe("1");
});

test("a stored video is read back from the private host", async () => {
  respond = () => new Response("bytes", { headers: { "content-type": "video/mp4" } });
  expect(await loadVideo("reels/item/1")).toEqual({ bytes: Buffer.from("bytes"), type: "video/mp4" });
  expect(new URL(calls[0]!.url).hostname).toContain(".private.blob.");
  respond = () => new Response("", { status: 404 });
  await expect(loadVideo("reels/item/1")).rejects.toMatchObject({ message: "blob_missing" });
});

test("deleting twice is fine, and other errors are reported as codes", async () => {
  respond = () => Response.json({ error: { code: "not_found", message: "gone" } }, { status: 404 });
  await expect(deleteVideo("reels/item/1")).resolves.toBeUndefined();
  respond = () => Response.json({ error: { code: "forbidden", message: "secret detail" } }, { status: 403 });
  await expect(deleteVideo("reels/item/1")).rejects.toMatchObject({ message: "blob_unreachable" });
});

test("a storage service that hangs is given up on", async () => {
  vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error))));
  await expect(saveVideo("reels/item/1", { bytes: Buffer.from("v"), type: "video/mp4" }, 20)).rejects.toMatchObject({ message: "blob_timeout" });
});
