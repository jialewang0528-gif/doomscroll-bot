import { expect, test } from "vitest";
import { DATABASE_ONLY, EXTRAS, READING } from "./schedule.ts";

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
