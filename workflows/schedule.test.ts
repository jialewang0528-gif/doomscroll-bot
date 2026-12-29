import { expect, test } from "vitest";
import type { Retry } from "../src/media/failure.ts";
import { DATABASE_ONLY, EXTRAS, KILLED, nextWait, READING } from "./schedule.ts";

const sum = (delays: number[]) => delays.reduce((total, delay) => total + delay, 0);

test("reading survives an hour of outage wherever it starts, and always looks alive to the daily job", () => {
  // The last wait may begin just before the outage ends, so the tries before it must already span the hour.
  expect(sum(READING.slice(0, -1))).toBeGreaterThan(3600);
  // The daily job calls an item dead after six hours without a sign of life.
  expect(Math.max(...READING)).toBeLessThan(3600);
});

test("extras do not hold up the reply for more than two minutes", () => {
  expect(sum(EXTRAS)).toBeLessThan(120);
});

test("the ending outlasts a day without a database", () => {
  expect(sum(DATABASE_ONLY)).toBeGreaterThan(86_400);
});

/** The waits that a series of failures gets, until it is given up on. */
function waits(...kinds: (Retry | "killed")[]) {
  const spent = { wait: 0, again: 0 };
  return kinds.map((kind) => nextWait(spent, kind === "killed" ? KILLED : { code: "x", retry: kind, afterSeconds: 0 }, READING));
}

test("an outage does not use up the tries of an odd answer, or the other way round", () => {
  expect(waits("wait", "wait", "again", "wait", "again", "again")).toEqual([2, 10, 2, 30, 10, null]);
});

test("whatever happens in between, a call that may cost money is made three times at most", () => {
  expect(waits("killed", "wait", "again", "wait", "killed")).toEqual([2, 2, 10, 10, null]);
});

test("a hopeless failure is not retried", () => expect(waits("never")).toEqual([null]));

test("an outage is waited out until the schedule ends", () => {
  expect(waits(...Array<Retry>(READING.length + 1).fill("wait"))).toEqual([...READING, null]);
});

test("the wait that the other side asks for is kept, but never makes ours shorter", () => {
  const ask = (afterSeconds: number) => nextWait({ wait: 2, again: 0 }, { code: "x", retry: "wait", afterSeconds }, READING);
  expect([ask(0), ask(5), ask(300)]).toEqual([30, 30, 300]);
});
