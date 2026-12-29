import { config } from "../config.ts";
import { db } from "../db.ts";
import { parseEvents } from "./parse.ts";
import { ACCOUNT, delivery, OWNER } from "./payloads.fixture.ts";
import { receive, type Reply, type StartRun } from "./receive.ts";

const TABLES = ["owner", "messages", "deleted_mids", "items", "item_messages", "replies", "settings"];

/** Behaves like startProcessing: an attempt runs once however often it is asked for. */
export function fakeRunner() {
  const runs: string[] = [];
  const start = async (itemId: string, attempt: number) => {
    const run = `${itemId}:${attempt}`;
    if (!runs.includes(run)) runs.push(run);
  };
  return { runs, start };
}

export async function reset({ owner = OWNER, cap = 50 }: { owner?: string | null; cap?: number } = {}) {
  config().DAILY_ITEM_CAP = cap;
  await db().query(`TRUNCATE ${TABLES.join(", ")}`);
  if (owner) await db().query("INSERT INTO owner (sender_id) VALUES ($1)", [owner]);
}

export async function everyRow() {
  const tables = await Promise.all(TABLES.map(async (table) => [table, (await db().query(`SELECT * FROM ${table} ORDER BY 1`)).rows]));
  return Object.fromEntries(tables) as Record<string, Record<string, unknown>[]>;
}

export const items = async () => (await db().query("SELECT * FROM items ORDER BY created_at, content_key")).rows;

/** Like the route: replies when everything is saved and started, an error when Meta has to deliver again. */
export async function deliver(start: StartRun, ...messaging: unknown[]): Promise<Reply[]> {
  const { replies, complete } = await receive(parseEvents(delivery(...messaging), ACCOUNT), start);
  if (!(await complete)) throw new Error("receive_incomplete");
  return replies;
}

/** Makes every insert into a table slow, so another transaction reliably lands in the middle of it. */
export async function slowInserts(table: string, seconds: number) {
  await db().query(`CREATE OR REPLACE FUNCTION slow_down() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_sleep(${seconds}); RETURN NEW; END $$`);
  await db().query(`CREATE TRIGGER slow BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION slow_down()`);
  return async () => void (await db().query(`DROP TRIGGER slow ON ${table}`));
}
