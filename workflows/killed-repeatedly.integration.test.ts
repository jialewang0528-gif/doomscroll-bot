import { expect, test, vi } from "vitest";
import { killableRuns } from "./killed.fixture.ts";

const { live } = killableRuns();
const PAID = "POST generativelanguage.googleapis.com/v1beta/interactions";

test("without a kill it is the normal run", { timeout: 60_000 }, async () => {
  const life = await live(() => false);
  expect(life).toMatchObject({ kills: 0, videoReads: 1, claims: 1, videosLeft: [], item: { status: "ready", partial: false } });
  expect(life.answers).toHaveLength(1);
  expect(life.effects).toBeGreaterThan(20);
});

test("a process that dies every time the video was read pays three times at most, and the reel still ends", { timeout: 60_000 }, async () => {
  let reads = 0;
  const life = await live(({ when, what }) => when === "after" && what === PAID && reads++ < 20);
  expect(life.kills).toBeGreaterThanOrEqual(3);
  expect(life.videoReads).toBeLessThanOrEqual(3);
  expect(life).toMatchObject({ claims: 1, videosLeft: [], item: { status: "ready", partial: true } });
  expect(life.answers).toHaveLength(1);
});

test("a process that dies whenever it wants to end the reel leaves it to the daily job", { timeout: 60_000 }, async () => {
  const life = await live(({ when, what }) => when === "before" && what.includes("SET status = 'ready'"));
  expect(life).toMatchObject({ kills: 3, videoReads: 1, claims: 1, videosLeft: [], item: { status: "processing", analysis: expect.anything() } });
  expect(life.answers).toHaveLength(1);
});

test("a finding that was already paid for survives a kill during the other lookups", { timeout: 60_000 }, async () => {
  let saved = false;
  let killed = false;
  const life = await live(async ({ when, what }) => {
    if (when === "after" && what.includes("SET research = $3")) saved = true;
    if (killed || when !== "before" || !what.includes("api.github.com/users/")) return false;
    // GitHub is the slow one here, so the search has been answered by now.
    await vi.waitUntil(() => saved, { timeout: 3000 }).catch(() => {});
    killed = true;
    return true;
  });
  expect(life).toMatchObject({ kills: 1, searches: 1, item: { status: "ready" } });
  expect(life.item.research!.findings.map(({ match }) => match)).toEqual(["confirmed", "likely"]);
});
