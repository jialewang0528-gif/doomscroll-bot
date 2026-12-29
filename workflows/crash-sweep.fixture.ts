import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { db } from "../src/db.ts";
import { addItem, countEffects, createWorld, READING, readItem, resetDatabase, run, startOver, type World } from "./world.fixture.ts";

/** Crashes once at every request and every database statement of a run, in turn, and checks the ending each time. */
export function crashSweep(when: "before" | "after"): void {
  let world: World;
  beforeEach(async () => {
    await resetDatabase();
    world = createWorld();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { world.restore(); vi.restoreAllMocks(); });

  test(`a crash ${when} any single request or statement still ends well`, { timeout: 240_000 }, async () => {
    const total = await countEffects(world);
    expect(total).toBeGreaterThan(20);
    for (let crashAt = 0; crashAt < total; crashAt++) {
      startOver(world);
      const id = await addItem();
      let crashed = false;
      world.onEffect = async (effect) => {
        if (crashed || effect.index !== crashAt || effect.when !== when) return;
        crashed = true;
        throw new Error("crash");
      };
      await run(id);
      world.onEffect = null;
      const item = await readItem(id);
      const where = `crash ${when} effect ${crashAt}`;
      expect(crashed, where).toBe(true);
      expect(item, where).toMatchObject({ status: "ready", partial: false, blob_path: null, analysis: { title: READING.title } });
      expect(item!.research!.findings.map((found) => found.match), where).toEqual(["confirmed", "likely"]);
      expect(world.blobs.size, where).toBe(0);
      expect(world.messages.length, where).toBeLessThanOrEqual(1);
      const claims = await db().query("SELECT 1 FROM replies WHERE reply_key = $1", [`item:${id}:1`]);
      expect(claims.rowCount, where).toBe(1);
    }
  });
}
