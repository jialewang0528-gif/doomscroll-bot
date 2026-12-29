import * as fc from "fast-check";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../src/db.ts";
import { startProcessing } from "../src/start.ts";
import { addItem, createWorld, decidesReply, down, finish, geminiAnswer, isGemini, readItem, resetDatabase, VIDEO_URL, type World } from "./world.fixture.ts";

const outage = (...lengths: number[]) => fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 2, arbitrary: fc.constantFrom(...lengths) });

/** What goes wrong in one history. Each fault happens at a random request or statement. */
const history = fc.record({
  caption: fc.constantFrom(null, "A caption"),
  source: fc.constantFrom<string | null>(VIDEO_URL, VIDEO_URL, VIDEO_URL, null, "https://www.instagram.com/reel/x/"),
  faults: fc.array(fc.record({
    at: fc.nat({ max: 35 }),
    kind: fc.constantFrom("crash before", "crash after", "unsend", "restart", "send again", "start again"),
  }), { maxLength: 4 }),
  /** Requests each service refuses before it works again. 99 is longer than any schedule. */
  outages: fc.record({ gemini: outage(1, 9, 99), storage: outage(2, 99), github: outage(2, 99), meta: outage(2, 99) }),
  garbage: fc.boolean(),
});
type History = typeof history extends fc.Arbitrary<infer T> ? T : never;

async function live(world: World, plan: History): Promise<void> {
  const left = { ...plan.outages };
  let answers = 0;
  world.override = (url) => {
    if (isGemini(url)) {
      if (left.gemini-- > 0) return down();
      return plan.garbage && answers++ === 0 ? geminiAnswer("garbage") : null;
    }
    if (url.hostname === "api.github.com" && left.github-- > 0) return new Response("", { status: 403 });
    if (url.href === VIDEO_URL && left.meta-- > 0) return down();
    // Deleting always works, or a leftover video would be the outage's fault. The daily job covers that case.
    return url.hostname === "vercel.com" && !url.pathname.endsWith("/delete") && left.storage-- > 0 ? down() : null;
  };

  const id = await addItem({ caption: plan.caption, sourceUrl: plan.source });
  let attempt = 1;
  let round = 1;
  let unsent = false;
  let claimsAllowed = 0;
  let decided = 0;
  const claims = async () => (await db().query("SELECT 1 FROM replies")).rowCount!;
  const next = async (when: string, change: string, rounds: number) => {
    const moved = await db().query(`UPDATE items SET status = 'received', ${change} WHERE id = $1 AND (${when})`, [id]);
    if (moved.rowCount === 0) return;
    attempt++;
    round += rounds;
    await startProcessing(id, attempt);
  };
  const act: Record<string, () => Promise<void>> = {
    "unsend": async () => {
      if (unsent) return;
      await db().query("DELETE FROM items WHERE id = $1", [id]);
      unsent = true;
      claimsAllowed = Math.max(await claims(), decided);
    },
    // What the daily job does with a run that seems dead.
    "restart": () => next("status = 'processing'", "attempt = attempt + 1", 0),
    // What a second share does, once it is worth reading again.
    "send again": () => next("status = 'failed' OR partial", `attempt = attempt + 1, round = round + 1, error_code = NULL, analysis = NULL,
      research = NULL, partial = false, search_text = ''`, 1),
    "start again": () => startProcessing(id, attempt),
  };
  const faults = [...plan.faults];
  world.onEffect = async ({ index, when, inTransaction, body }) => {
    if (when === "after" && decidesReply(body)) decided = round;
    const next = faults.findIndex(({ at, kind }) => index >= at && (kind.startsWith("crash") ? kind === `crash ${when}` : when === "after" && !inTransaction));
    if (next < 0) return;
    const [{ kind }] = faults.splice(next, 1) as [History["faults"][number]];
    if (kind.startsWith("crash")) throw new Error("crash");
    const hook = world.onEffect;
    world.onEffect = null;
    await act[kind]!();
    world.onEffect = hook;
  };
  await startProcessing(id, 1);
  for (let done = 1; done <= attempt; done++) await finish(id, done);
  world.onEffect = null;

  const item = await readItem(id);
  expect(world.blobs.size, "leftover videos").toBe(0);
  expect(world.messages.length, "messages per claim").toBeLessThanOrEqual(await claims());
  if (unsent) {
    expect(item, "written after an unsend").toBeUndefined();
    expect(await claims(), "replies decided after an unsend").toBeLessThanOrEqual(claimsAllowed);
    return;
  }
  expect(["ready", "failed"], "ending").toContain(item!.status);
  expect(item!.attempt).toBe(attempt);
  expect(item!.blob_path).toBeNull();
  expect(item!.error_code === null, "a reason exactly when something is missing").toBe(item!.status === "ready" && !item!.partial);
  if (plan.caption) expect(item!.status, "a caption is never lost").toBe("ready");
  if (item!.status === "ready") expect(item!.analysis!.title).not.toBe("");
  const keys = (await db().query<{ reply_key: string }>("SELECT reply_key FROM replies")).rows.map((row) => row.reply_key);
  expect(keys.filter((key) => key.startsWith("item:")).length, "one answer per round").toBeLessThanOrEqual(round);
  expect(keys, "the last round is answered").toContain(`item:${id}:${round}`);
}

/** Runs random histories, more of them with HISTORIES=100. On a failure fast-check prints the seed and the smallest history it found. */
export function randomHistories(seed: number): void {
  const numRuns = Number(process.env.HISTORIES ?? 10);
  let world: World;
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    world = createWorld();
  });
  afterEach(() => { world.restore(); vi.restoreAllMocks(); });

  test(`${numRuns} random histories from seed ${seed} all end correctly`, { timeout: 300_000 }, async () => {
    await fc.assert(fc.asyncProperty(history, async (plan) => {
      world.onEffect = null;
      world.effects = 0;
      world.messages.length = 0;
      world.blobs.clear();
      await resetDatabase();
      await live(world, plan);
    }), { seed, numRuns, endOnFailure: true });
  });
}
