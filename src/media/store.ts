import { BlobNotFoundError, del, get, put } from "@vercel/blob";
import { Failure, guarded } from "./failure.ts";
import { MAX_VIDEO_BYTES, readCapped, type Media, type MediaType } from "./fetch.ts";

const SLICE_BYTES = 256 * 1024;
/** Short, because the reply waits for it and the copy is only needed for a retry. */
const SAVE_TIMEOUT_MS = 30_000;

/** The attempt is in the path so an old run's cleanup cannot delete a newer run's video. */
export function videoPath(itemId: string, attempt: number): string {
  return `reels/${itemId}/${attempt}`;
}

/** As a stream, because fetch copies a whole body, and a second copy of a large video is too much for this server. */
function inSlices(bytes: Buffer): ReadableStream<Uint8Array> {
  let from = 0;
  return new ReadableStream({
    pull(controller) {
      if (from >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(from, (from += SLICE_BYTES)));
    },
  });
}

export async function saveVideo(path: string, { bytes, type }: Media, timeoutMs = SAVE_TIMEOUT_MS): Promise<void> {
  await guarded("blob", () =>
    put(path, inSlices(bytes), {
      access: "private",
      allowOverwrite: true,
      contentType: type,
      // The default would keep it in caches for a month after we delete it.
      cacheControlMaxAge: 60,
      // Storage deletes it by itself if every cleanup of ours fails.
      ttlDays: 1,
      abortSignal: AbortSignal.timeout(timeoutMs),
    }),
  );
}

export async function loadVideo(path: string): Promise<Media> {
  return guarded("blob", async () => {
    const found = await get(path, { access: "private", useCache: false, abortSignal: AbortSignal.timeout(30_000) });
    if (!found || found.statusCode !== 200) throw new Failure("blob_missing", "again");
    return { bytes: await readCapped(found.stream, MAX_VIDEO_BYTES), type: found.blob.contentType as MediaType };
  });
}

/** Safe to repeat: deleting a video that is already gone succeeds. */
export async function deleteVideo(blobPath: string): Promise<void> {
  await guarded("blob", async () => {
    try {
      await del(blobPath, { abortSignal: AbortSignal.timeout(30_000) });
    } catch (error) {
      if (!(error instanceof BlobNotFoundError)) throw error;
    }
  });
}
