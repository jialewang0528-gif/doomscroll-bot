import { sleep } from "workflow";
import { DATABASE_ONLY, EXTRAS, KILLED, LATER, nextWait, READING, SLOW_AFTER_SECONDS, SOON, type Failed } from "./schedule.ts";
import type { ErrorCode } from "../src/types.ts";
import { reasonFor } from "./reasons.ts";
import { cleanUp, explain, finish, keepCaption, readCaptionOnly, readVideo, reply, rereadCaption, research, sayItIsSlow, tryOnce, type Outcome, type Reading } from "./stages.ts";

/**
 * Reads and researches one reel. Steps pass only ids: everything else is in Postgres and private storage,
 * so nothing from the reel is kept in the workflow's own log.
 *
 * Every step makes one try. The retries are counted here, because this function's progress survives a killed
 * process, and a step's own memory does not.
 */
export async function processReel(itemId: string, attempt: number): Promise<void> {
  "use workflow";
  const reading = await readAndSayIfSlow(itemId, attempt);
  if (reading.saved) {
    // He hears back now. Research goes on without him.
    await persist(EXTRAS, () => replyStep(itemId, attempt));
    if (reading.unread) await persist(LATER, () => rereadCaptionStep(itemId, attempt, reading.why ?? "internal"));
    await persist(EXTRAS, () => researchStep(itemId, attempt));
    await persist(EXTRAS, () => explainStep(itemId, attempt));
  }
  await persist(DATABASE_ONLY, () => finishStep(itemId, attempt, reading.why ?? "internal"));
  await persist(READING, () => cleanUpStep(itemId, attempt));
}

/** Tries a step until it works or its kind of failure has used up its tries. Then it returns the failure. */
async function persist<T>(delays: readonly number[], step: (tries: number) => Promise<Outcome<T>>): Promise<Outcome<T>> {
  const spent = { wait: 0, again: 0 };
  for (;;) {
    const outcome = await step(spent.wait + spent.again).catch((): { failed: Failed } => ({ failed: KILLED }));
    if ("result" in outcome) return outcome;
    const seconds = nextWait(spent, outcome.failed, delays);
    if (seconds === null) return outcome;
    await pause(seconds, process.env.STAGE_RETRY_DELAY_MS);
  }
}

/** Tests set the variables so that they do not wait for hours. */
async function pause(seconds: number, override: string | undefined): Promise<void> {
  const milliseconds = Number(override ?? seconds * 1000);
  if (milliseconds > 0) await sleep(milliseconds);
}

/** `unread` means that the caption was kept as it is, because Google was down. */
type Answered = Reading & { unread?: true };

async function readAndSayIfSlow(itemId: string, attempt: number): Promise<Answered> {
  const reading = read(itemId, attempt);
  const slow = pause(SLOW_AFTER_SECONDS, process.env.SLOW_NOTICE_MS).then(() => "slow" as const);
  // Waited for, so the notice can never come after the answer.
  if ((await Promise.race([reading, slow])) === "slow") await slowStep(itemId, attempt).catch(() => {});
  return reading;
}

async function read(itemId: string, attempt: number): Promise<Answered> {
  const video = await persist(READING, (tries) => readVideoStep(itemId, attempt, tries));
  const reading: Reading = "result" in video ? video.result : { saved: false, why: reasonFor(video.failed.code) };
  const { saved, why } = reading;
  if (saved || !why) return reading;
  const caption = await persist(SOON, () => readCaptionStep(itemId, attempt, why));
  if ("result" in caption) return { saved: caption.result, why };
  const kept = await persist(EXTRAS, () => keepCaptionStep(itemId, attempt, why));
  return { saved: "result" in kept && kept.result, why, unread: true };
}

async function readVideoStep(itemId: string, attempt: number, tries: number): Promise<Outcome<Reading>> {
  "use step";
  return tryOnce("read", itemId, () => readVideo(itemId, attempt, tries === 0));
}

async function readCaptionStep(itemId: string, attempt: number, why: ErrorCode): Promise<Outcome<boolean>> {
  "use step";
  return tryOnce("caption", itemId, () => readCaptionOnly(itemId, attempt, why));
}

async function keepCaptionStep(itemId: string, attempt: number, why: ErrorCode): Promise<Outcome<boolean>> {
  "use step";
  return tryOnce("keep_caption", itemId, () => keepCaption(itemId, attempt, why));
}

async function rereadCaptionStep(itemId: string, attempt: number, why: ErrorCode): Promise<Outcome<void>> {
  "use step";
  return tryOnce("reread_caption", itemId, () => rereadCaption(itemId, attempt, why));
}

async function slowStep(itemId: string, attempt: number): Promise<Outcome<void>> {
  "use step";
  return tryOnce("slow_notice", itemId, () => sayItIsSlow(itemId, attempt));
}

async function replyStep(itemId: string, attempt: number): Promise<Outcome<void>> {
  "use step";
  return tryOnce("reply", itemId, () => reply(itemId, attempt));
}

async function researchStep(itemId: string, attempt: number): Promise<Outcome<void>> {
  "use step";
  return tryOnce("research", itemId, () => research(itemId, attempt));
}

async function explainStep(itemId: string, attempt: number): Promise<Outcome<void>> {
  "use step";
  return tryOnce("explain", itemId, () => explain(itemId, attempt));
}

async function finishStep(itemId: string, attempt: number, problem: ErrorCode): Promise<Outcome<void>> {
  "use step";
  return tryOnce("finish", itemId, () => finish(itemId, attempt, problem));
}

async function cleanUpStep(itemId: string, attempt: number): Promise<Outcome<void>> {
  "use step";
  return tryOnce("clean_up", itemId, () => cleanUp(itemId, attempt));
}

/** One try each. The SDK's own retries would hide a killed step from the count above. */
for (const step of [readVideoStep, readCaptionStep, keepCaptionStep, rereadCaptionStep, slowStep, replyStep, researchStep, explainStep, finishStep, cleanUpStep]) {
  Object.assign(step, { maxRetries: 0 });
}
