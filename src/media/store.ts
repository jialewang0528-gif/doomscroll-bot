import { BlobNotFoundError, del, get, put } from "@vercel/blob";
import { Failure, guarded } from "./failure.ts";
import { MAX_VIDEO_BYTES, readCapped, type MediaType } from "./fetch.ts";

const TIMEOUT_MS = 100_000;
const MULTIPART_FROM_BYTES = 20 * 1024 * 1024;

/** The attempt is in the path so an old run's cleanup cannot delete a newer run's video. */
export function videoPath(itemId: string, attempt: number): string {
  return `reels/${itemId}/${attempt}`;
}

export async function saveVideo(path: string, bytes: Buffer, type: MediaType): Promise<void> {
  await guarded("blob", () =>
    put(path, bytes, {
      access: "private",
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: type,
      multipart: bytes.length > MULTIPART_FROM_BYTES,
      cacheControlMaxAge: 60,
      // Storage deletes it by itself if every cleanup of ours fails.
      ttlDays: 1,
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
    }),
  );
}

export async function loadVideo(path: string): Promise<{ bytes: Buffer; type: string }> {
  return guarded("blob", async () => {
    const found = await get(path, { access: "private", useCache: false, abortSignal: AbortSignal.timeout(60_000) });
    if (!found || found.statusCode !== 200) throw new Failure("blob_missing", "again");
    return { bytes: await readCapped(found.stream, MAX_VIDEO_BYTES), type: found.blob.contentType };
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
