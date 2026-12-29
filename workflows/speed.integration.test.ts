import { afterEach, beforeEach, expect, test } from "vitest";
import { addItem, createWorld, isGemini, resetDatabase, run, type World } from "./world.fixture.ts";

/** Seconds each service usually takes for a 60-second reel. Estimates, played faster than real time. */
const SCALE = 4;
const DATABASE = 0.01;
function secondsFor(url: URL, body: string): number {
  if (isGemini(url)) return body.includes('"type":"video"') ? 20 : body.includes("google_search") ? 8 : 4;
  if (url.hostname === "lookaside.fbsbx.com") return 2;
  if (url.hostname === "vercel.com") return url.searchParams.has("pathname") ? 1.5 : 0.2;
  if (url.hostname.endsWith("blob.vercel-storage.com")) return 1;
  return 0.4;
}

let world: World;
beforeEach(async () => {
  await resetDatabase();
  world = createWorld();
});
afterEach(() => world.restore());

const wait = (seconds: number) => new Promise((resolve) => setTimeout(resolve, (seconds * 1000) / SCALE));

test("from share to reply, everything but the model takes a few seconds", async () => {
  const id = await addItem();
  const started = performance.now();
  const now = () => ((performance.now() - started) * SCALE) / 1000;
  const model: [number, number][] = [];
  const count = { http: 0, database: 0 };
  let repliedAt = 0;
  world.onEffect = async ({ url, when, body }) => {
    if (when === "after") {
      if (url?.hostname === "graph.facebook.com") repliedAt = now();
      return;
    }
    if (repliedAt === 0) count[url ? "http" : "database"]++;
    const from = now();
    await wait(url ? secondsFor(url, body) : DATABASE);
    if (url && isGemini(url)) model.push([from, now()]);
  };
  await run(id);

  let modelSeconds = 0;
  let covered = 0;
  for (const [from, to] of model.sort((a, b) => a[0] - b[0])) {
    // Only what he waited for. Research goes on after the reply.
    modelSeconds += Math.max(0, Math.min(to, repliedAt) - Math.max(from, covered));
    covered = Math.max(covered, to);
  }
  const rest = repliedAt - modelSeconds;
  process.stdout.write(`speed: reply after ${repliedAt.toFixed(1)}s, model ${modelSeconds.toFixed(1)}s, everything else ${rest.toFixed(1)}s, ${count.http} requests, ${count.database} statements\n`);
  expect(rest).toBeLessThan(20);
  expect(count).toEqual({ http: 4, database: 5 });
});
