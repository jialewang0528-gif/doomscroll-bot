import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

// A relay to the real database that can go silent without closing, like a lost network path.
let silent = false;
const relay = createServer((near) => {
  const url = new URL(process.env.DATABASE_URL!);
  const far = connect(Number(url.port), url.hostname);
  const pass = (from: Socket, to: Socket) => from.on("data", (data) => { if (!silent) to.write(data); }).on("error", () => {}).on("close", () => to.destroy());
  pass(near, far);
  pass(far, near);
});
let direct: string;

beforeAll(async () => {
  direct = process.env.DATABASE_URL!;
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
});
afterAll(() => { relay.close(); });

test("five silent connections are given up on, and the pool works again", async () => {
  const relayed = new URL(direct);
  relayed.port = String((relay.address() as AddressInfo).port);
  vi.resetModules();
  const { config } = await import("./config.ts");
  config().DATABASE_URL = relayed.href;
  const { db, inTransaction } = await import("./db.ts");
  await Promise.all(Array.from({ length: 5 }, () => db().query("SELECT pg_sleep(0.05)")));
  silent = true;
  const began = Date.now();
  const stuck = await Promise.allSettled([
    ...Array.from({ length: 4 }, () => db().query("SELECT 1")),
    inTransaction((client) => client.query("SELECT 1")),
  ]);
  expect(stuck.map((result) => result.status)).toEqual(Array(5).fill("rejected"));
  expect(Date.now() - began).toBeLessThan(25_000);
  silent = false;
  expect((await db().query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  await db().end();
}, 40_000);
