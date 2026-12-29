import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { config } from "../config.ts";
import { db } from "../db.ts";
import { delivery, dm, reel, sign, STRANGER, T0 } from "./payloads.fixture.ts";
import { everyRow, fakeRunner, items, reset } from "./testkit.fixture.ts";

const { startProcessing, sent } = vi.hoisted(() => ({
  startProcessing: vi.fn<(itemId: string, attempt: number) => Promise<void>>(), sent: [] as string[],
}));
vi.mock("../start.ts", () => ({ startProcessing }));
vi.mock("../instagram/send.ts", () => ({ sendReply: async (key: string) => void (sent.includes(key) || sent.push(key)) }));
vi.mock("next/server", () => ({ after: (work: () => Promise<void>) => void work() }));
const { POST } = await import("../../app/api/instagram/route.ts");

const errors = vi.spyOn(console, "error").mockImplementation(() => {});
vi.spyOn(console, "warn").mockImplementation(() => {});
let runner = fakeRunner();
const post = (body: BodyInit, headers: HeadersInit) => POST(new Request("https://app.example/api/instagram", { method: "POST", body, headers, duplex: "half" } as RequestInit));
const send = async (...messaging: unknown[]) => {
  const body = JSON.stringify(delivery(...messaging));
  const began = Date.now();
  const { status } = await post(body, { "x-hub-signature-256": sign(body) });
  expect(Date.now() - began, "answered before Meta gives up").toBeLessThan(4800);
  return status;
};
const share = (n: number | string) => dm(`m${n}`, { attachments: [reel(String(n))] });
const many = (count: number) => Array.from({ length: count }, (_, n) => share(n + 1));

beforeEach(async () => {
  await reset();
  runner = fakeRunner();
  startProcessing.mockReset().mockImplementation(runner.start);
  sent.length = 0;
  errors.mockClear();
});

describe("strange requests", () => {
  test("a body that never ends is given up on in time, and leaves nothing", async () => {
    const drip = new ReadableStream<Uint8Array>({ async pull(controller) { await wait(300); controller.enqueue(new Uint8Array(1)); } });
    const began = Date.now();
    expect((await post(drip, { "x-hub-signature-256": sign("forged") })).status).toBe(500);
    expect(Date.now() - began).toBeLessThan(4800);
    expect(errors.mock.calls).toEqual([["webhook_not_saved", "timed_out"]]);
    expect(await items()).toEqual([]);
  });

  test("the content type does not matter, only the signature does", async () => {
    for (const [n, type] of ["text/plain", "multipart/form-data", "application/json; charset=utf-16", ""].entries()) {
      const body = JSON.stringify(delivery(share(n + 1)));
      expect((await post(body, { "x-hub-signature-256": sign(body), "content-type": type })).status).toBe(200);
    }
    expect(await items()).toHaveLength(4);
  });

  test("a compressed body is never unpacked, so it cannot blow up in memory", async () => {
    const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024));
    const headers = { "content-encoding": "gzip" };
    expect((await post(bomb, { ...headers, "x-hub-signature-256": "sha256=00" })).status).toBe(401);
    expect((await post(bomb, { ...headers, "x-hub-signature-256": sign(bomb) })).status).toBe(200);
    expect(errors.mock.calls).toEqual([["webhook_invalid_json"]]);
  });

  test("without a well-formed signature the body is never read, and a forged one never reaches the database", async () => {
    const trips = vi.spyOn(pg.Client.prototype, "query");
    let read = 0;
    const big = () => new ReadableStream<Uint8Array>({ pull(controller) { read++; controller.enqueue(new Uint8Array(65_536)); } }, { highWaterMark: 0 });
    for (const headers of [{}, { "x-hub-signature-256": "sha256=00" }]) expect((await post(big(), headers)).status).toBe(401);
    expect(read).toBe(0);
    const answers = await Promise.all(Array.from({ length: 50 }, () => post(big(), { "x-hub-signature-256": sign("forged") })));
    expect(answers.every(({ status }) => status === 413)).toBe(true);
    expect(trips).not.toHaveBeenCalled();
    trips.mockRestore();
  });

  test("two signature headers are refused, even when one or both are right", async () => {
    const body = JSON.stringify(delivery(share(1)));
    for (const other of [sign(body), "sha256=00", ""]) {
      const headers = new Headers({ "x-hub-signature-256": sign(body) });
      headers.append("x-hub-signature-256", other);
      expect((await post(body, headers)).status).toBe(401);
    }
    expect(await items()).toEqual([]);
  });
});

describe("huge batches", () => {
  test("a thousand events take a fixed number of database trips, first time and again", async () => {
    const trips = vi.spyOn(pg.Client.prototype, "query");
    for (const _ of [1, 2]) {
      trips.mockClear();
      expect(await send(...many(1000))).toBe(200);
      expect(trips.mock.calls.length).toBeLessThan(25);
    }
    trips.mockRestore();
    expect(await items()).toHaveLength(1000);
    expect(runner.runs).toHaveLength(50);
  });

  test("a thousand events filling the largest body Vercel passes on are saved and answered in time", async () => {
    const LARGEST = 4.5 * 1024 * 1024;
    const events = many(1000);
    const room = Math.floor((LARGEST - JSON.stringify(delivery(...events)).length) / 1000) - 20;
    const body = JSON.stringify(delivery(...events.map((event) => ({ ...event, message: { ...event.message, text: "n".repeat(room) } })))).padEnd(LARGEST);
    expect(body).toHaveLength(LARGEST);
    const began = Date.now();
    expect((await post(body, { "x-hub-signature-256": sign(body) })).status).toBe(200);
    expect(Date.now() - began).toBeLessThan(4800);
    expect(await items()).toHaveLength(1000);
    expect((await everyRow()).messages).toHaveLength(1000);
    expect((await post(`${body} `, { "x-hub-signature-256": sign(`${body} `) })).status).toBe(413);
  });

  test("a thousand strangers cost one look at the owner", async () => {
    const trips = vi.spyOn(pg.Client.prototype, "query");
    expect(await send(...many(1000).map((event) => ({ ...event, sender: { id: STRANGER } })))).toBe(200);
    expect(trips.mock.calls.length).toBe(1);
    trips.mockRestore();
    expect((await everyRow()).items).toEqual([]);
  });

  test("one event that cannot be saved does not hold up the other 99", async () => {
    await db().query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.mid = 'm50' THEN RAISE 'no'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON items FOR EACH ROW EXECUTE FUNCTION refuse()`);
    expect(await send(...many(100))).toBe(500);
    expect(await items()).toHaveLength(99);
    expect(errors.mock.calls).toEqual([["receive_not_saved", "P0001"]]);
    await db().query("DROP FUNCTION refuse CASCADE");
    expect(await send(...many(100))).toBe(200);
    expect(await items()).toHaveLength(100);
  });

  test("events that worked are answered at once, and never again, while others in the batch keep failing", async () => {
    await send(share(1), share(2));
    await db().query("UPDATE items SET status = 'ready', analysis = '{\"title\":\"T\"}'");
    const [ready] = await items();
    const batch = [dm("again", { attachments: [reel("1")] }, { at: T0 + 1 }), dm("odd", { is_unsupported: true }), share(3), share(4)];
    startProcessing.mockImplementation(async (itemId, attempt) => {
      if ((await items()).find((item) => item.id === itemId).mid === "m4") throw new Error("down");
      await runner.start(itemId, attempt);
    });
    for (let round = 0; round < 5; round++) {
      expect(await send(...batch)).toBe(500);
      expect(sent.toSorted()).toEqual([`already:again:${ready.id}`, "unreadable:odd"].toSorted());
      expect(runner.runs).toHaveLength(3);
    }
    startProcessing.mockImplementation(runner.start);
    expect(await send(...batch)).toBe(200);
    expect(sent).toHaveLength(2);
    expect(runner.runs).toHaveLength(4);
  });
});

/** Every delivery is answered in time, possibly with 500. Once the trouble is over, Meta's retry completes each exactly once. */
async function burstThenRetry(count: number) {
  const events = many(count);
  const first = await Promise.all(events.map((event) => send(event)));
  await wait(200);
  expect(await Promise.all(events.map((event) => send(event)))).toEqual(Array(count).fill(200));
  expect(await items()).toHaveLength(count);
  expect(runner.runs).toHaveLength(count);
  return first;
}

describe("a database in trouble", () => {
  test("all five connections busy: deliveries wait or fail, and none is lost", async () => {
    const taken = await Promise.all(Array.from({ length: 5 }, () => db().connect()));
    setTimeout(() => taken.forEach((client) => client.release()), 3300);
    expect(await burstThenRetry(30)).toContain(500);
  });

  test("a frozen server holding the inbox lock: deliveries fail in time, then recover", async () => {
    const frozen = new pg.Client({ connectionString: config().DATABASE_URL });
    await frozen.connect();
    await frozen.query("BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('inbox', 0))");
    setTimeout(() => void frozen.end(), 3600);
    expect(await burstThenRetry(12)).toContain(500);
  });

  test("our own transactions let go by themselves if this server is frozen", async () => {
    await db().query(`CREATE TABLE limits (name text, value text);
      CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO limits SELECT name, current_setting(name) FROM unnest(ARRAY['lock_timeout', 'statement_timeout', 'idle_in_transaction_session_timeout']) name;
        RETURN NEW; END $$;
      CREATE TRIGGER note BEFORE INSERT ON settings FOR EACH ROW EXECUTE FUNCTION note()`);
    await send(share(1));
    const { rows } = await db().query("SELECT * FROM limits").finally(() => db().query("DROP FUNCTION note CASCADE; DROP TABLE limits"));
    expect(rows).toEqual([{ name: "lock_timeout", value: "3s" }, { name: "statement_timeout", value: "3s" }, { name: "idle_in_transaction_session_timeout", value: "5s" }]);
  });

  test("nothing stays on a connection after a delivery, so a shared connection pool cannot mix deliveries up", async () => {
    await Promise.all(many(8).map((event) => send(event)));
    const state = await Promise.all(Array.from({ length: 5 }, () => db().query(
      `SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle,
        (SELECT count(*)::int FROM pg_prepared_statements) AS prepared, (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS locks, pg_sleep(0.05)::text AS s`)));
    for (const { rows } of state) expect(rows).toEqual([{ lock: "0", statement: "0", idle: "0", prepared: 0, locks: 0, s: "" }]);
  });
});

describe("a database waking up", () => {
  const direct = config().DATABASE_URL;
  let sockets: Socket[] = [];
  afterEach(async () => { await reconnect(direct); sockets.forEach((socket) => socket.destroy()); sockets = []; });

  /** New connections go to `url`; the old ones are closed from the database's side. */
  async function reconnect(url: string) {
    db().options.connectionString = url;
    const admin = new pg.Client({ connectionString: direct });
    await admin.connect();
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
    await admin.end();
    await wait(100);
  }

  /** Accepts at once but only passes data on after `readyAt`, like a hosted database that was asleep. */
  async function sleeping(readyAt: number) {
    const { port, hostname } = new URL(direct);
    const server = createServer((client) => {
      const upstream = connect(Number(port), hostname);
      sockets.push(client, upstream);
      for (const socket of [client, upstream]) socket.on("error", () => {});
      client.pause();
      setTimeout(() => { client.pipe(upstream); upstream.pipe(client); }, Math.max(0, readyAt - Date.now()));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    server.unref();
    await reconnect(direct.replace(`:${port}/`, `:${(server.address() as AddressInfo).port}/`));
  }

  test("a quick wake-up is only a slower answer", async () => {
    await sleeping(Date.now() + 1500);
    expect(await send(share(1))).toBe(200);
  });

  test("a slow one costs a retry, never a reel", async () => {
    await sleeping(Date.now() + 4500);
    expect(await send(share(1))).toBe(500);
    await wait(1500);
    expect(await send(share(1))).toBe(200);
    expect(await items()).toHaveLength(1);
    expect(runner.runs).toHaveLength(1);
  }, 15_000);
});
