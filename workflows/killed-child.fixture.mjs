// Runs the real workflow in its own process, so that a test can kill it. Started by killed.fixture.ts.
import { pathToFileURL } from "node:url";
import { setWorld } from "@workflow/core/runtime";
import { createWorld } from "@workflow/world-local";
import pg from "pg";
import { getHookByToken, getRun, start } from "workflow/api";
import { HookConflictError } from "workflow/errors";

const { PARENT, WORKFLOW_ID, BUNDLE, DATA_DIR, ITEM_ID } = process.env;
const realFetch = globalThis.fetch;
const realQuery = pg.Client.prototype.query;

/** The parent answers when this process may go on. Instead of an answer it can kill this process. */
const ask = (when, what) => realFetch(`${PARENT}/effect`, { method: "POST", body: JSON.stringify({ item: ITEM_ID, when, what }) }).then((response) => response.text());

async function around(what, run) {
  await ask("before", what);
  const result = await run();
  await ask("after", what);
  return result;
}

globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(PARENT)) return realFetch(input, init);
  const { host, pathname } = new URL(url);
  return around(`${init?.method ?? "GET"} ${host}${pathname}`, () => realFetch(`${PARENT}/fetch`, {
    method: "POST", headers: { "x-url": url, "x-method": init?.method ?? "GET" }, body: init?.body ?? undefined, duplex: "half", signal: init?.signal,
  }));
};
pg.Client.prototype.query = function (...args) {
  const callback = typeof args.at(-1) === "function" ? args.pop() : null;
  const done = around(String(args[0]?.text ?? args[0]).replace(/\s+/g, " ").trim(), () => Reflect.apply(realQuery, this, args));
  if (!callback) return done;
  done.then((result) => callback(null, result), (error) => callback(error));
};

const world = createWorld({ dataDir: DATA_DIR, recoverActiveRuns: true });
const { POST } = await import(pathToFileURL(BUNDLE).href);
world.registerHandler("__wkf_workflow_", POST);
await world.start();
setWorld(world);
const token = `reel:${ITEM_ID}:1`;
await start({ workflowId: WORKFLOW_ID }, [ITEM_ID, 1], { hook: { token, minRetention: "30d" } }).catch((error) => {
  if (!HookConflictError.is(error)) throw error;
});
await getRun((await getHookByToken(token)).runId).returnValue;
process.exit(0);
