import { waitForSleep } from "@workflow/vitest";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getHookByToken, getRun } from "workflow/api";
import { getWorld } from "workflow/runtime";
import { startProcessing } from "../src/start.ts";
import { READING, SLOW_AFTER_SECONDS } from "./schedule.ts";
import { addItem, createWorld, down, isFirstModel, isGemini, readItem, resetDatabase, type World } from "./world.fixture.ts";

let world: World;
beforeEach(async () => {
  await resetDatabase();
  // The other tests skip the waits. Here they are the real ones, and the SDK is asked to end each of them early.
  vi.stubEnv("STAGE_RETRY_DELAY_MS", undefined);
  vi.stubEnv("SLOW_NOTICE_MS", undefined);
  world = createWorld();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { world.restore(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

test("two hours of a reader that never answers, with every wait really slept", { timeout: 60_000 }, async () => {
  world.override = (url) => (isGemini(url) ? down() : null);
  const id = await addItem({ caption: null });
  await startProcessing(id, 1);
  const { runId } = await getHookByToken(`reel:${id}:1`);
  const run = getRun(runId);

  let ended = false;
  const end = run.returnValue.finally(() => { ended = true; });
  while (!ended) {
    const asleep = await waitForSleep(run, { timeout: 2000, pollInterval: 10 }).catch(() => null);
    if (asleep && !ended) await run.wakeUp();
  }
  await end;

  const events = await (await getWorld()).events.list({ runId, pagination: { limit: 1000 } });
  const slept = events.data.flatMap((event) => (event.eventType === "wait_created"
    ? [Math.round((new Date(event.eventData.resumeAt).getTime() - new Date(event.createdAt).getTime()) / 1000)] : []));
  expect(slept.toSorted((a, b) => a - b)).toEqual([...READING, SLOW_AFTER_SECONDS].toSorted((a, b) => a - b));
  expect(await readItem(id)).toMatchObject({ status: "failed", error_code: "unreadable" });
  expect(world.messages.map(({ text }) => text)).toEqual([
    "Got it. Reading is slow right now, I'll message you as each reel is done.", "I couldn't read that one. Send it again to retry, or send a screen recording.",
  ]);
  expect(world.asks.filter(isFirstModel)).toHaveLength(READING.length + 1);
});
