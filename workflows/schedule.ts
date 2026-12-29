import type { Retry } from "../src/media/failure.ts";

/** Seconds to wait before each retry. The first is short, because most failures are over in a moment. */

/** Almost two hours, so Meta or Google can be down for an hour and the reel is still read. */
export const READING = [2, 10, 30, 60, 180, 300, 600, 900, 1200, 1800, 1800];

/** For research and the caption. He already has his answer, or is waiting for it. */
export const EXTRAS = [2, 10, 30, 60];

/** Before he gets the caption as it is. He is waiting. */
export const SOON = [2];

/** For reading that caption properly once Google is back. Never six hours apart, or the daily job takes the run for dead. */
export const LATER = [300, 900, 1800, 3600, 7200, 10_800, 14_400];

/** Giving an item its ending needs only our own database, so it waits about a day for it to come back. */
export const DATABASE_ONLY = [...READING, ...Array<number>(24).fill(3600)];

/** After this long without a reading, he is told that it is slow. */
export const SLOW_AFTER_SECONDS = 60;

/** Retries of a question that may have been paid for, counted apart from outages. So at most three rounds. */
const MAX_AGAIN = 2;

export type Failed = { code: string; retry: Retry; afterSeconds: number };
export type Spent = { wait: number; again: number };

/** A step whose process died. It may have paid before it died. */
export const KILLED: Failed = { code: "killed", retry: "again", afterSeconds: 0 };

/** Seconds until the next try, or null to give up. Each kind of failure uses up only its own tries. */
export function nextWait(spent: Spent, failed: Failed, delays: readonly number[]): number | null {
  if (failed.retry === "never") return null;
  const used = spent[failed.retry]++;
  const delay = delays[used];
  if (delay === undefined || (failed.retry === "again" && used >= MAX_AGAIN)) return null;
  return Math.max(delay, failed.afterSeconds);
}
