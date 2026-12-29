import type { Client } from "@modelcontextprotocol/client";
import { connect as tcp, createServer, type AddressInfo, type Socket } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { call, connect, seed, startServer } from "./harness.fixture.ts";

// Neon stops the database when nobody uses it. This proxy stands in for that: it can drop, freeze, delay or refuse connections.
type Mode = "up" | "slow" | "down";
let mode: Mode = "up";
let delayMs = 0;
const sockets = new Set<Socket>();
const real = new URL(process.env.DATABASE_URL!);
const proxy = createServer((client) => {
  if (mode === "down") return client.destroy();
  setTimeout(() => {
    const server = tcp(Number(real.port), real.hostname);
    client.pipe(server).pipe(client);
    for (const socket of [client, server]) {
      sockets.add(socket);
      socket.on("error", () => {}).on("close", () => { sockets.delete(socket); client.destroy(); server.destroy(); });
    }
  }, mode === "slow" ? delayMs : 0);
});

let server: Awaited<ReturnType<typeof startServer>>;
let client: Client;
const log = vi.spyOn(console, "error").mockImplementation(() => {});
beforeAll(async () => {
  await seed({ analysis: { title: "Awake" } });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const through = new URL(real);
  through.port = String((proxy.address() as AddressInfo).port);
  db().options.connectionString = through.href;
  // The ones opened before the proxy existed would go around it.
  while (db().idleCount > 0) (await db().connect()).release(true);
  server = await startServer();
  client = await connect(server.url);
});
afterAll(() => { server.close(); for (const socket of sockets) socket.destroy(); proxy.close(); });

/** Leaves the pool holding connections opened through the proxy, as after normal use. */
beforeEach(async () => {
  mode = "up";
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await Promise.all([1, 2, 3].map(() => call(client, "reels_list")));
  log.mockClear();
});

async function timed() {
  const started = performance.now();
  return { ...(await call(client, "reels_list")), ms: performance.now() - started };
}

test("connections dropped while idle: the next call still answers", async () => {
  for (const socket of sockets) socket.destroy();
  const { isError, text } = await timed();
  expect([isError, text.includes("Awake")]).toEqual([false, true]);
});

test("connections that went silent: the next call still answers, soon", async () => {
  for (const socket of sockets) { socket.unpipe(); socket.pause(); }
  const { isError, text, ms } = await timed();
  expect([isError, text.includes("Awake")]).toEqual([false, true]);
  expect(ms).toBeLessThan(8_000);
}, 40_000);

test("a slow wake-up, longer than one connection attempt waits: the call still answers", async () => {
  for (const socket of sockets) socket.destroy();
  mode = "slow";
  delayMs = 4_000;
  setTimeout(() => { delayMs = 200; }, 3_000);
  const { isError, text } = await timed();
  expect([isError, text.includes("Awake")]).toEqual([false, true]);
}, 40_000);

test("still down after a retry: the message says what to do", async () => {
  mode = "down";
  for (const socket of sockets) socket.destroy();
  const { isError, text, ms } = await timed();
  expect([isError, text]).toEqual([true, "The saved reels are waking up after a quiet spell. Make the same call again in a few seconds."]);
  expect(ms).toBeLessThan(13_000);
  expect(log.mock.calls).toContainEqual(["mcp_read_failed", "unreachable"]);
}, 40_000);

test("the database restarting in the middle of a call: the call still answers", async () => {
  const blocker = await db().connect();
  await blocker.query("BEGIN; LOCK TABLE items IN ACCESS EXCLUSIVE MODE");
  const waiting = timed();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await blocker.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
  await blocker.query("COMMIT");
  blocker.release();
  const { isError, text } = await waiting;
  expect([isError, text.includes("Awake")]).toEqual([false, true]);
  expect(log.mock.calls).toEqual([["mcp_read_failed", "57P01"]]);
});
