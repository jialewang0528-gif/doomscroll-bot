import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../src/db.ts";
import { addItem, countEffects, createWorld, isGemini, MP4, readItem, resetDatabase, run, startOver, VIDEO_URL, type World } from "./world.fixture.ts";

type Path = { item?: { sourceUrl?: string | null; caption?: string | null }; prepare?: (world: World) => void; expected: object };
const GOOGLE = "https://generativelanguage.googleapis.com";

/** A video over the inline limit goes through Google's file upload, which adds four more requests. */
function serveLargeVideo(world: World): void {
  const large = Buffer.concat([MP4, Buffer.alloc(15 * 1024 * 1024)]);
  const file = { name: "files/f1", uri: `${GOOGLE}/v1beta/files/f1`, state: "PROCESSING" };
  world.override = (url) => {
    if (url.href === VIDEO_URL) return new Response(large, { headers: { "content-type": "video/mp4" } });
    if (!isGemini(url)) return null;
    if (url.pathname === "/upload/v1beta/files") return new Response("{}", { headers: { "x-goog-upload-url": `${GOOGLE}/upload/session` } });
    if (url.pathname === "/upload/session") return Response.json({ file });
    return url.pathname === "/v1beta/files/f1" ? Response.json({ ...file, state: "ACTIVE" }) : null;
  };
}

/** Every way through the workflow. The points to crash at are recorded from a clean run, not listed by hand. */
const PATHS: Record<string, Path> = {
  "a normal reel": { expected: { status: "ready", partial: false, error_code: null, research: { howToUse: "Follow its README." } } },
  "a large video": { prepare: serveLargeVideo, expected: { status: "ready", partial: false } },
  "only a caption": { item: { sourceUrl: null }, expected: { status: "ready", partial: true, error_code: null } },
  "nothing to read": { item: { sourceUrl: null, caption: null }, expected: { status: "failed", error_code: "video_unavailable" } },
};

export function crashSweep(path: string, when: "before" | "after"): void {
  const { item: fields, prepare, expected } = PATHS[path]!;
  let world: World;
  beforeEach(async () => {
    await resetDatabase();
    world = createWorld();
    prepare?.(world);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { world.restore(); vi.restoreAllMocks(); });

  test(`${path}: a crash ${when} any single request or statement still ends well`, { timeout: 240_000 }, async () => {
    const total = await countEffects(world, fields);
    expect(total).toBeGreaterThan(8);
    for (let crashAt = 0; crashAt < total; crashAt++) {
      startOver(world);
      const id = await addItem(fields);
      let crashed = false;
      world.onEffect = async (effect) => {
        if (crashed || effect.index !== crashAt || effect.when !== when) return;
        crashed = true;
        throw new Error("crash");
      };
      await run(id);
      world.onEffect = null;
      const where = `crash ${when} effect ${crashAt} of ${total}`;
      expect(crashed, where).toBe(true);
      const item = await readItem(id);
      expect(item, where).toMatchObject({ ...expected, blob_path: null });
      for (const { webSummary } of item!.research?.findings ?? []) expect(webSummary ?? "", where).not.toContain("Not checked");
      expect(world.blobs.size, where).toBe(0);
      expect(world.messages.length, where).toBeLessThanOrEqual(1);
      expect((await db().query("SELECT 1 FROM replies WHERE reply_key = $1", [`item:${id}:1`])).rowCount, where).toBe(1);
    }
  });
}
