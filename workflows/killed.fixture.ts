import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { getWorkflowRef } from "@workflow/vitest";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { db } from "../src/db.ts";
import { addItem, createWorld, geminiAnswer, isGemini, OWNER_ID, READING, readItem, resetDatabase, VIDEO_URL, type World } from "./world.fixture.ts";

type Effect = { index: number; when: "before" | "after"; what: string };
type Life = { child: ChildProcess; effects: number; kills: number; shouldKill: (effect: Effect) => boolean | Promise<boolean> };

const root = fileURLToPath(new URL("..", import.meta.url));

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Runs items in processes that really die. Nothing in them gets to clean up: no catch, no finally, no ROLLBACK.
 * The outside services live here, so they remember what a dead process asked of them.
 */
export function killableRuns() {
  const lives = new Map<string, Life>();
  let world: World;
  const server = createServer(async (request, response) => {
    const body = await bodyOf(request);
    if (request.url === "/effect") {
      const { item, when, what } = JSON.parse(body.toString()) as { item: string; when: Effect["when"]; what: string };
      const life = lives.get(item)!;
      if (when === "before") life.effects++;
      if (!(await life.shouldKill({ index: life.effects - 1, when, what }))) return response.end();
      life.kills++;
      life.child.kill("SIGKILL");
      return undefined;
    }
    const answer = await fetch(request.headers["x-url"] as string, {
      method: request.headers["x-method"] as string,
      // The fake services read JSON as text and a video as bytes, like the real workflow sends them.
      body: body.length === 0 ? null : body[0] === "{".charCodeAt(0) ? body.toString() : new Uint8Array(body),
    });
    const { "content-type": type = "", "x-goog-upload-url": upload = "" } = Object.fromEntries(answer.headers);
    response.writeHead(answer.status, { "content-type": type, "x-goog-upload-url": upload });
    return response.end(Buffer.from(await answer.arrayBuffer()));
  });

  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    world = createWorld();
  });
  beforeEach(resetDatabase);
  afterAll(() => {
    world.restore();
    server.closeAllConnections();
    server.close();
  });

  const searches = () => world.asks.filter((ask) => ask.includes("google_search")).length;

  /** Starts processes until one gets to the end. Returns what the item cost and how it ended. */
  async function live(shouldKill: Life["shouldKill"], fields: Parameters<typeof addItem>[0] = {}) {
    const tag = `Reel ${crypto.randomUUID().slice(0, 8)}`;
    world.override = (url, body) => {
      const caption = /Reel [\da-f]{8}/.exec(body)?.[0];
      return isGemini(url) && caption && url.href !== VIDEO_URL ? geminiAnswer({ ...READING, title: caption }) : null;
    };
    const searchesBefore = searches();
    const id = await addItem({ caption: tag, ...fields });
    const life = { effects: 0, kills: 0, shouldKill } as Life;
    lives.set(id, life);
    const { port } = server.address() as AddressInfo;
    for (let process_ = 0; process_ < 30; process_++) {
      let output = "";
      life.child = spawn(process.execPath, [fileURLToPath(new URL("killed-child.fixture.mjs", import.meta.url))], {
        cwd: root,
        env: {
          ...process.env, PARENT: `http://127.0.0.1:${port}`, WORKFLOW_ID: getWorkflowRef("processReel").workflowId, ITEM_ID: id,
          BUNDLE: `${root}.workflow-data/bundle/combined.mjs`, DATA_DIR: `${root}.workflow-data/killed/${id}`, NODE_OPTIONS: "",
        },
      });
      for (const stream of [life.child.stdout!, life.child.stderr!]) stream.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      const [code, signal] = (await once(life.child, "exit")) as [number | null, string | null];
      if (code === 0) break;
      expect(signal, output).toBe("SIGKILL");
    }
    const paid = world.asks.filter((ask) => ask.includes(tag));
    return {
      item: (await readItem(id))!, effects: life.effects, kills: life.kills,
      videoReads: paid.filter((ask) => ask.includes('"type":"video"')).length,
      searches: searches() - searchesBefore,
      answers: world.messages.filter(({ to, text }) => to === OWNER_ID && text.includes(tag)).map(({ text }) => text),
      claims: (await db().query("SELECT 1 FROM replies WHERE reply_key = $1", [`item:${id}:1`])).rowCount,
      videosLeft: [...world.blobs.keys()].filter((path) => path.includes(id)),
    };
  }

  /** Kills one process at every request and statement in turn. The points are recorded from a clean run. */
  async function killEverywhere(when: Effect["when"]) {
    const { effects } = await live(() => false);
    const points = Array.from({ length: effects }, (_, i) => i);
    const results: ({ point: string } & Awaited<ReturnType<typeof live>>)[] = [];
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let point = points.shift(); point !== undefined; point = points.shift()) {
        let at = "";
        const result = await live((effect) => {
          if (at || effect.index < point! || effect.when !== when) return false;
          at = effect.what.slice(0, 90);
          return true;
        });
        results.push({ point: `killed ${when} ${point}: ${at}`, ...result });
      }
    }));
    return { effects, results };
  }
  return { live, killEverywhere };
}
