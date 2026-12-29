import type { ErrorCode } from "../src/types.ts";
import { cleanUp, finish, readCaptionOnly, readProblem, readVideo, research, runStage, type StageResult } from "./stages.ts";
import { DATABASE_ONLY, EXTRAS, READING } from "./schedule.ts";

/**
 * Reads and researches one reel. Steps pass only ids: everything else is in Postgres and private storage,
 * so nothing from the reel is kept in the workflow's own log.
 */
export async function processReel(itemId: string, attempt: number): Promise<void> {
  "use workflow";
  let problem: ErrorCode = "internal";
  try {
    problem = await readAndResearch(itemId, attempt);
  } catch {
    // A step that crashed too often. The item still gets an ending below.
  }
  try {
    await finishStep(itemId, attempt, problem);
  } finally {
    await cleanUpStep(itemId, attempt);
  }
}

/** Returns why there is no reading. The value is not used when there is one. */
async function readAndResearch(itemId: string, attempt: number): Promise<ErrorCode> {
  let result = await readVideoStep(itemId, attempt);
  if (result !== "ok" && result !== "stop") result = await readCaptionStep(itemId, attempt, result);
  if (result === "ok") result = await researchStep(itemId, attempt);
  return result === "ok" || result === "stop" ? "internal" : result;
}

async function readVideoStep(itemId: string, attempt: number): Promise<StageResult> {
  "use step";
  return runStage<StageResult>({ name: "read", itemId, delays: READING, work: (tries) => readVideo(itemId, attempt, tries), giveUp: readProblem });
}
readVideoStep.maxRetries = READING.length;

async function readCaptionStep(itemId: string, attempt: number, problem: ErrorCode): Promise<StageResult> {
  "use step";
  return runStage<StageResult>({ name: "caption", itemId, delays: EXTRAS, work: () => readCaptionOnly(itemId, attempt, problem), giveUp: () => problem });
}
readCaptionStep.maxRetries = EXTRAS.length;

async function researchStep(itemId: string, attempt: number): Promise<StageResult> {
  "use step";
  return runStage<StageResult>({ name: "research", itemId, delays: EXTRAS, work: (tries) => research(itemId, attempt, tries), giveUp: () => "stop" });
}
researchStep.maxRetries = EXTRAS.length;

async function finishStep(itemId: string, attempt: number, problem: ErrorCode): Promise<StageResult> {
  "use step";
  return runStage<StageResult>({ name: "finish", itemId, delays: DATABASE_ONLY, work: () => finish(itemId, attempt, problem), giveUp: () => "stop" });
}
finishStep.maxRetries = DATABASE_ONLY.length;

async function cleanUpStep(itemId: string, attempt: number): Promise<StageResult> {
  "use step";
  return runStage<StageResult>({ name: "clean_up", itemId, delays: READING, work: () => cleanUp(itemId, attempt), giveUp: () => "stop" });
}
cleanUpStep.maxRetries = READING.length;
