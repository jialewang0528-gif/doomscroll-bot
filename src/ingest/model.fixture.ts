import * as fc from "fast-check";
import { expect, vi } from "vitest";
import { config } from "../config.ts";
import { db } from "../db.ts";
import { finishEndings, restartStuck, startWaiting } from "./daily.ts";
import { parseEvents } from "./parse.ts";
import { ACCOUNT, delivery, dm, lookaside, OWNER, T0 } from "./payloads.fixture.ts";
import { receive, type Reply } from "./receive.ts";

/*
 * Random histories against real Postgres, compared after every step with the small model below.
 * The model is written from SPEC.md, one plain step at a time, and shares no code with the real thing.
 */

type Message = { mid: string; at: number; reels: string[]; text: boolean };
/** What the start of each run does in this step, in turn: works, never happens, or happens but is not confirmed. */
type Fault = "ok" | "lost" | "unconfirmed";
/** `born` tells an item apart from an earlier one for the same reel that was unsent. */
type Item = { born: number; copies: Map<string, number>; status: string; attempt: number; round: number; read: boolean; partial: boolean; oneImage: boolean; diedAt: boolean; neverBegins: boolean };
type Model = {
  items: Map<string, Item>; typed: Set<string>; unsent: Set<string>; delivered: Set<string>;
  charged: Map<string, number>; day: number; today: number; cap: number; births: number; runs: Set<string>; replies: Map<string, string>; owed: Set<string>;
};
type Real = { runs: Set<string> };

/** "ig:" reels arrive as a page link, "media:" reels with a video address. Fewer reels means more collisions. */
const REELS = ["ig:PAGE001", "media:1", "media:2"];
const MESSAGES: Message[] = [
  ["media:1"], ["media:1"], ["media:1", "media:2"], ["media:2", "media:1"], ["ig:PAGE001"], ["ig:PAGE001", "media:2"], ["media:1"], [],
].map((reels, n) => ({ mid: `m${n}`, at: T0 + n * 1000, reels, text: n % 3 === 0 }));

const attachment = (key: string, at: number) => key.startsWith("ig:")
  ? { type: "share", payload: { url: "https://www.instagram.com/reel/PAGE001/", title: "Page" } }
  : { type: "ig_reel", payload: { reel_video_id: key.slice(6), title: `Reel ${key.slice(6)}`, url: lookaside(key.slice(6), String(at)) } };
const incoming = ({ mid, at, reels, text }: Message) => dm(mid, {
  ...(text ? { text: `note ${mid}` } : {}), ...(reels.length > 0 ? { attachments: reels.map((key) => attachment(key, at)) } : {}),
  ...(reels.length === 0 && !text ? { is_unsupported: true } : {}),
}, { at });
const unsending = (mid: string) => dm(mid, { is_deleted: true });

// ---- The real side ----

function starter(real: Real, faults: Fault[]) {
  let call = 0;
  return async (itemId: string, attempt: number) => {
    const fault = faults[call++ % faults.length];
    if (fault === "lost") throw new Error("lost");
    const { rows } = await db().query("SELECT 1 FROM items WHERE id = $1", [itemId]);
    expect(rows, "only saved items are started").toHaveLength(1);
    real.runs.add(`${itemId}:${attempt}`);
    if (fault === "unconfirmed") throw new Error("unconfirmed");
  };
}

/** Like sendReply: the first claim of a key is the only one. What was sent goes in a table of its own. */
async function sendAll(replies: Reply[]) {
  for (const { key, text, to } of replies) {
    expect(to).toBe(OWNER);
    const { rowCount } = await db().query("INSERT INTO replies (reply_key) VALUES ($1) ON CONFLICT DO NOTHING", [key]);
    if (rowCount) await db().query("INSERT INTO sent (text) VALUES ($1)", [text]);
  }
}

/** The workflow's ending: every reel here has a caption, so nothing fails for good. An ending that exists is kept. */
async function finish(itemId: string, attempt: number) {
  await db().query(`UPDATE items SET status = 'ready', partial = partial OR analysis IS NULL, updated_at = now(),
    analysis = coalesce(analysis, '{"title":"Title"}') WHERE id = $1 AND attempt = $2 AND status IN ('received', 'processing')`, [itemId, attempt]);
  await tell(itemId);
}

async function deliverReal(real: Real, events: unknown[], faults: Fault[], diesBeforeReplying = false): Promise<boolean> {
  const { replies, complete: completing } = await receive(parseEvents(delivery(...events), ACCOUNT), starter(real, faults));
  const complete = await completing;
  if (!diesBeforeReplying) await sendAll(replies);
  return complete;
}

async function tell(itemId: string) {
  const { rows } = await db().query("SELECT round FROM items WHERE id = $1", [itemId]);
  await sendAll([{ key: `item:${itemId}:${rows[0].round}`, to: OWNER, text: "the answer" }]);
}

// ---- The model side ----

const runOf = (item: Item) => `${item.born}:${item.attempt}`;
const answerOf = (item: Item) => `item:${item.born}:${item.round}`;
const newest = (item: Item) => [...item.copies].reduce((a, b) => (b[1] > a[1] ? b : a))[0];

/** Lets waiting items in, oldest first, and starts them. Returns false if any start was not confirmed. */
function admitAndStart(model: Model, waiting: [string, Item][], faults: Fault[]): { ok: boolean; held: Set<string> } {
  const held = new Set<string>();
  let ok = true;
  let call = 0;
  for (const [key, item] of waiting) {
    const run = runOf(item);
    if (!model.charged.has(run)) {
      if (model.today >= model.cap) { held.add(key); continue; }
      model.charged.set(run, model.day);
      model.today++;
    }
    const fault = faults[call++ % faults.length];
    if (fault !== "lost") model.runs.add(run);
    if (fault !== "ok") ok = false;
  }
  return { ok, held };
}

function deliverModel(model: Model, messages: Message[], faults: Fault[], diesBeforeReplying = false): boolean {
  const kept = messages.filter((message) => !model.unsent.has(message.mid)).toSorted((a, b) => a.at - b.at);
  const waiting = new Map<string, Item>();
  const reply = (key: string, kind: string) => { if (!diesBeforeReplying && !model.replies.has(key)) model.replies.set(key, kind); };
  for (const { mid, at, reels, text } of kept) {
    if (text) model.typed.add(mid);
    if (reels.length === 0 && !text) reply(`unreadable:${mid}`, "unreadable");
    for (const key of reels) {
      const item = model.items.get(key);
      if (!item) {
        model.items.set(key, { born: model.births++, copies: new Map([[mid, at]]), status: "received", attempt: 1, round: 1, read: false, partial: false, oneImage: false, diedAt: false, neverBegins: false });
        continue;
      }
      const isNew = !item.copies.has(mid);
      item.copies.set(mid, at);
      const copy = `already:${mid}:${item.born}`;
      if (isNew && (item.status === "failed" || (item.partial && !item.oneImage && key.startsWith("media:")))) {
        model.items.set(key, { ...item, status: "received", attempt: item.attempt + 1, round: item.round + 1, read: false, partial: false, oneImage: false, diedAt: false, neverBegins: false });
        continue;
      }
      if (isNew && item.read) model.owed.add(copy);
      if (model.owed.has(copy) && item.read) reply(copy, item.partial && !item.oneImage ? "already partial" : "already");
    }
  }
  for (const { reels } of kept) for (const key of reels) {
    const item = model.items.get(key)!;
    if (item.status === "received") waiting.set(key, item);
  }
  const { ok, held } = admitAndStart(model, [...waiting], faults);
  if (held.size > 0) reply("limit", "limit");
  // Nothing more than the caption will ever come of a page, so the answer does not wait for the run.
  for (const [key, item] of waiting) if (key.startsWith("ig:") && !held.has(key)) reply(answerOf(item), "answer");
  return ok;
}

function unsendModel(model: Model, mid: string) {
  model.unsent.add(mid);
  model.typed.delete(mid);
  for (const [key, item] of model.items) if (item.copies.delete(mid) && item.copies.size === 0) model.items.delete(key);
}

// ---- Steps ----

type Step = fc.AsyncCommand<Model, Real>;
/** How often each kind of step and reply came up, so a test that stops exercising something fails. */
const seen = new Map<string, number>();
const step = (name: string, run: (model: Model, real: Real) => Promise<void>, check: (model: Readonly<Model>) => boolean = () => true): Step => ({
  check: (model) => check(model),
  run: async (model, real) => {
    const kind = name.replace(/ (m\d|ig:|media:|\().*?(?= (begins|answers|ends|dies|five|in the|in vain)|$)/, "");
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
    await run(model, real);
    for (const reply of model.replies.values()) seen.set(`reply: ${reply}`, (seen.get(`reply: ${reply}`) ?? 0) + 1);
    await compare(model, real);
  },
  toString: () => name,
});
const message = fc.constantFrom(...MESSAGES);
const faults = fc.oneof({ weight: 3, arbitrary: fc.constant<Fault[]>(["ok"]) },
  { weight: 2, arbitrary: fc.array(fc.constantFrom<Fault>("ok", "lost", "unconfirmed"), { minLength: 1, maxLength: 3 }) });
const names = (messages: Message[]) => messages.map((each) => each.mid).join("+");

const steps: fc.Arbitrary<Step>[] = [
  // Covers first sends, redeliveries, late old messages, and the same reel sent again, because messages share reels.
  fc.record({ batch: fc.uniqueArray(message, { minLength: 1, maxLength: 3 }), faults }).map(({ batch, faults }) => (
    step(`deliver ${names(batch)} (${faults})`, async (model, real) => {
      const complete = await deliverReal(real, batch.map(incoming), faults);
      expect(complete, "answers 200 exactly when everything is started").toBe(deliverModel(model, batch, faults));
      if (complete) for (const { mid } of batch) model.delivered.add(mid);
    }))),
  message.map((one) => step(`deliver ${one.mid} in vain, dying before the replies`, async (model, real) => {
    await deliverReal(real, [incoming(one)], ["ok"], true);
    deliverModel(model, [one], ["ok"], true);
  })),
  message.map((one) => step(`deliver ${one.mid} five times at once`, async (model, real) => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => deliverReal(real, [incoming(one)], ["ok"])));
    deliverModel(model, [one], ["ok"]);
    model.delivered.add(one.mid);
    expect(answers).toEqual(Array(5).fill(true));
  })),
  message.map(({ mid }) => step(`unsend ${mid}`, async (model, real) => {
    expect(await deliverReal(real, [unsending(mid)], ["ok"])).toBe(true);
    unsendModel(model, mid);
  })),
  message.map((one) => step(`unsend ${one.mid} in the same batch`, async (model, real) => {
    expect(await deliverReal(real, [incoming(one), unsending(one.mid)], ["ok"])).toBe(true);
    unsendModel(model, one.mid);
  })),
  faults.map((faults) => step(`daily job (${faults})`, (model, real) => daily(model, real, faults))),
  fc.constant(step("midnight", async (model) => nextDay(model))),
];

/** Listed more than once below, because most of the time no run is ready for them. */
const runSteps: fc.Arbitrary<Step>[] = [
  fc.constantFrom(...REELS).map((key) => step(`run of ${key} begins`, async (model) => {
    const item = model.items.get(key)!;
    await db().query("UPDATE items SET status = 'processing', updated_at = now() WHERE content_key = $1 AND attempt = $2", [key, item.attempt]);
    item.status = "processing";
  }, (model) => canRun(model, key, ["received"]))),
  // He is answered as soon as there is a reading, while the research still runs.
  fc.record({ key: fc.constantFrom(...REELS), kind: fc.constantFrom("in full", "partial", "one image"), told: fc.boolean() }).map(({ key, kind, told }) => (
    step(`run of ${key} answers ${kind}${told ? "" : " untold"}`, async (model) => {
      const item = Object.assign(model.items.get(key)!, {
        status: "processing", read: true, partial: kind !== "in full", oneImage: kind === "one image", diedAt: false });
      const { rows } = await db().query(`UPDATE items SET status = 'processing', updated_at = now(), partial = $2, error_code = $3, analysis = '{"title":"Title"}'
        WHERE content_key = $1 RETURNING id`, [key, item.partial, { "in full": null, partial: "page", "one image": "one_image" }[kind]]);
      if (!told) return;
      model.replies.set(answerOf(item), "answer");
      await tell(rows[0].id);
    }, (model) => canRun(model, key, ["received", "processing"]) && !model.items.get(key)!.read))),
  fc.record({ key: fc.constantFrom(...REELS), end: fc.constantFrom("ready", "partial", "failed"), told: fc.boolean() }).map(({ key, end, told }) => (
    step(`run of ${key} ends ${end}${told ? "" : " untold"}`, (model) => endRun(model, key, end, told),
      (model) => canRun(model, key, ["received", "processing"])))),
  fc.constantFrom(...REELS).map((key) => step(`run of ${key} dies`, async (model) => {
    model.items.get(key)!.diedAt = true;
    await db().query("UPDATE items SET updated_at = now() - interval '7 hours' WHERE content_key = $1", [key]);
  }, (model) => model.items.get(key)?.status === "processing")),
  fc.constantFrom(...REELS).map((key) => step(`run of ${key} dies before it begins`, async (model) => {
    model.items.get(key)!.neverBegins = true;
  }, (model) => canRun(model, key, ["received"]))),
  fc.record({ key: fc.constantFrom(...REELS), times: fc.integer({ min: 1, max: 3 }) }).map(({ key, times }) => (
    step(`run of ${key} dies ${times} days in a row`, async (model, real) => {
      for (let day = 0; day < times && canRun(model, key, ["received", "processing"]); day++) {
        Object.assign(model.items.get(key)!, { status: "processing", diedAt: true });
        await db().query("UPDATE items SET status = 'processing', updated_at = now() - interval '7 hours' WHERE content_key = $1", [key]);
        await nextDay(model);
        await daily(model, real, ["ok"]);
      }
    }, (model) => canRun(model, key, ["received", "processing"])))),
];

/** What was read before stays as it is, and then the run cannot fail any more. */
async function endRun(model: Model, key: string, end: string, told: boolean) {
  const item = model.items.get(key)!;
  if (!item.read) Object.assign(item, { read: end !== "failed", partial: end === "partial" });
  item.status = item.read ? "ready" : "failed";
  const { rows } = await db().query(`UPDATE items SET status = $2, partial = $3, updated_at = now(), error_code = CASE WHEN $2 = 'failed' THEN 'internal' ELSE error_code END,
    analysis = CASE WHEN $2 = 'ready' THEN '{"title":"Title"}'::jsonb END WHERE content_key = $1 RETURNING id`, [key, item.status, item.partial]);
  if (!told) return;
  model.replies.set(answerOf(item), "answer");
  await tell(rows[0].id);
}

const canRun = (model: Readonly<Model>, key: string, from: string[]) => {
  const item = model.items.get(key);
  return item !== undefined && !item.neverBegins && from.includes(item.status) && model.runs.has(runOf(item));
};

/** Records are kept for longer than two days here, because the model never forgets one. */
async function nextDay(model: Model) {
  model.today = 0;
  model.day++;
  await db().query("UPDATE settings SET updated_at = updated_at - interval '1 day', expires_at = expires_at + interval '9 days'");
}

async function daily(model: Model, real: Real, faults: Fault[]) {
  await restartStuck();
  await finishEndings(finish);
  const { rows } = await db().query("SELECT content_key FROM items ORDER BY created_at, id");
  const complete = await startWaiting(starter(real, faults), 0).then(() => true, () => false);
  for (const item of model.items.values()) {
    const admittedOn = model.charged.get(runOf(item));
    const lost = item.status === "received" && admittedOn !== undefined && admittedOn < model.day;
    if (lost || (item.status === "processing" && item.diedAt)) {
      item.diedAt = false;
      item.neverBegins = false;
      if (item.attempt < 3) Object.assign(item, { status: "received", attempt: item.attempt + 1 });
      else Object.assign(item, { status: "ready", partial: item.partial || !item.read, read: true });
    }
    if (item.status === "ready" || item.status === "failed") model.replies.set(answerOf(item), "answer");
  }
  const received = rows.map((row) => [row.content_key, model.items.get(row.content_key)!] as [string, Item]).filter(([, item]) => item.status === "received");
  const letIn = ([, item]: [string, Item]) => model.charged.has(runOf(item));
  const { ok } = admitAndStart(model, [...received.filter(letIn), ...received.filter((each) => !letIn(each))], faults);
  expect(complete).toBe(ok);
}

/** The database, the runs and the replies must be exactly what the model says, and the promises in SPEC.md must hold. */
async function compare(model: Model, real: Real) {
  const items = (await db().query(`SELECT content_key, mid, sent_at, status, attempt, round, partial, analysis IS NOT NULL AS read,
    (SELECT array_agg(mid ORDER BY mid) FROM item_messages WHERE item_id = items.id) AS copies FROM items ORDER BY content_key`)).rows;
  const messages = (await db().query("SELECT mid FROM messages ORDER BY mid")).rows.map((row) => row.mid);
  const unsent = (await db().query("SELECT mid FROM deleted_mids ORDER BY mid")).rows.map((row) => row.mid);
  expect(items.map(({ content_key, sent_at, ...rest }) => ({ key: content_key, at: sent_at.getTime(), ...rest }))).toEqual(
    [...model.items].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => ({
      key, mid: newest(item), at: item.copies.get(newest(item)), status: item.status, attempt: item.attempt, round: item.round,
      partial: item.partial, read: item.read, copies: [...item.copies.keys()].sort(),
    })));
  expect(messages).toEqual([...model.typed].sort());
  expect(unsent).toEqual([...model.unsent].sort());
  expect(real.runs.size, "every run the model expects, and no other").toBe(model.runs.size);
  const texts = (await db().query("SELECT text FROM sent")).rows.map((row) => row.text as string);
  expect(kinds(texts)).toEqual([...model.replies.values()].sort());

  // Promises that do not depend on the model being right.
  expect(items.filter((item) => item.copies.some((mid: string) => model.unsent.has(mid))), "I9").toEqual([]);
  for (const { mid, reels } of MESSAGES.filter((each) => model.delivered.has(each.mid) && !model.unsent.has(each.mid))) {
    expect(reels.filter((key) => !items.some((item) => item.content_key === key)), `I1: ${mid}`).toEqual([]);
  }
  // A run admitted yesterday whose start was lost may begin today, so what is counted is admissions.
  const charged = await db().query("SELECT count(*)::int AS n FROM settings WHERE key LIKE 'run:%' AND updated_at >= date_trunc('day', now(), 'UTC')");
  expect(charged.rows[0].n, "I10").toBeLessThanOrEqual(model.cap);
}

function kinds(texts: Iterable<string>): string[] {
  const known: [RegExp, string][] = [
    [/^I can't read that kind of message\. Share the reel/, "unreadable"], [/^Already saved, but only from its caption: .+\. Send a screen/, "already partial"],
    [/^Already saved: .+\. Ask Claude about it\.$/, "already"], [/^Saved, but I've hit today's limit\./, "limit"], [/^the answer$|^Saved, but only from its caption: Page\nInstagram gave me just a link\./, "answer"],
  ];
  return [...texts].map((text) => known.find(([shape]) => shape.test(text))?.[1] ?? `unexpected: ${text}`).sort();
}

/** With the faults over, a few ordinary days must bring every saved reel to an ending, and no delivery may be missing. */
async function settleEverything(model: Model, real: Real) {
  const isOpen = ({ status }: Item) => status === "received" || status === "processing";
  for (let day = 0; day < 12 && [...model.items.values()].some(isOpen); day++) {
    await nextDay(model);
    await db().query("UPDATE items SET updated_at = now() - interval '7 hours' WHERE status = 'processing'");
    for (const item of model.items.values()) if (item.status === "processing") item.diedAt = true;
    await daily(model, real, ["ok"]);
    for (const key of model.items.keys()) {
      if (!canRun(model, key, ["received"])) continue;
      await endRun(model, key, "ready", false);
    }
    await compare(model, real);
  }
  const open = await db().query("SELECT content_key, status FROM items WHERE status IN ('received', 'processing')");
  expect(open.rows, "I6: every item ends").toEqual([]);
  await daily(model, real, ["ok"]);
  const untold = await db().query("SELECT 1 FROM items WHERE NOT EXISTS (SELECT 1 FROM replies WHERE reply_key = 'item:' || id || ':' || round)");
  expect(untold.rowCount, "every ending is told").toBe(0);
}

const EXPECTED = [
  "deliver", "deliver five times at once", "unsend", "unsend in the same batch", "daily job", "midnight", "run of begins", "run of dies",
  "deliver in vain, dying before the replies", "run of answers in full", "run of answers partial", "run of answers one image", "run of ends ready", "run of ends partial", "run of ends failed",
  "reply: unreadable", "reply: already", "reply: already partial", "reply: limit", "reply: answer",
];

/**
 * Runs MODEL_RUNS random histories (250 unless set). A failure prints its seed and the shortest history found.
 * Several test files call this, each with a database of its own, so they run side by side.
 */
export async function explore(): Promise<void> {
  const numRuns = Number(process.env.MODEL_RUNS ?? 250);
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Only durability after a power cut is given up, which these histories do not test.
  await db().query("SET synchronous_commit = off");
  await db().query("CREATE TABLE sent (text text NOT NULL)");
  const property = fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.commands([...steps, ...runSteps, ...runSteps, ...runSteps], { maxCommands: 40, size: "max" }), async (cap, commands) => {
    config().DAILY_ITEM_CAP = cap;
    await db().query("DELETE FROM items; DELETE FROM messages; DELETE FROM deleted_mids; DELETE FROM settings; DELETE FROM owner; DELETE FROM replies; DELETE FROM sent");
    await db().query("INSERT INTO owner (sender_id) VALUES ($1)", [OWNER]);
    const model: Model = {
      items: new Map(), typed: new Set(), unsent: new Set(), delivered: new Set(), charged: new Map(), day: 0, today: 0, cap, births: 0, runs: new Set(), replies: new Map(), owed: new Set(),
    };
    const real: Real = { runs: new Set() };
    await fc.asyncModelRun(() => ({ model, real }), commands);
    await settleEverything(model, real);
  });
  await fc.assert(property, { numRuns });
  if (numRuns >= 1000) expect(EXPECTED.filter((kind) => !seen.has(kind)), "every kind of step and reply came up").toEqual([]);
  process.stdout.write(`model: ${numRuns} histories, ${[...seen].filter(([kind]) => !kind.startsWith("reply")).reduce((sum, [, n]) => sum + n, 0)} steps\n`);
}
