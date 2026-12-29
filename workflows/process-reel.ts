import type { ErrorCode } from "../src/types.ts";
import * as stages from "./stages.ts";

/** Seconds between tries. About two hours in total, so Meta, Google or storage can be down for an hour and the reel is still read. */
const LONG = [10, 30, 60, 180, 300, 600, 900, 1200, 1800, 1800];
/** For extras. The reading is already saved, and he is waiting for the reply. */
const SHORT = [5, 15, 45, 120];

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
    await settle(itemId, attempt, problem);
    await reply(itemId, attempt);
  } finally {
    await cleanUp(itemId, attempt);
  }
}

/** Returns why there is no reading. The value is not used when there is one. */
async function readAndResearch(itemId: string, attempt: number): Promise<ErrorCode> {
  let result = await begin(itemId, attempt);
  if (result === "ok") result = await copyVideo(itemId, attempt);
  if (result === "ok") result = await readVideo(itemId, attempt);
  if (result !== "ok" && result !== "stop") result = await readCaptionOnly(itemId, attempt, result);
  if (result === "ok") result = await research(itemId, attempt);
  if (result === "ok") result = await explain(itemId, attempt);
  return result === "ok" || result === "stop" ? "internal" : result;
}

async function begin(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "begin", itemId, delays: LONG, work: () => stages.begin(itemId, attempt), giveUp: () => "internal" });
}
begin.maxRetries = LONG.length;

async function copyVideo(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "copy", itemId, delays: LONG, work: () => stages.copyVideo(itemId, attempt), giveUp: stages.copyProblem });
}
copyVideo.maxRetries = LONG.length;

async function readVideo(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "read", itemId, delays: LONG, work: () => stages.readVideo(itemId, attempt), giveUp: stages.readProblem });
}
readVideo.maxRetries = LONG.length;

async function readCaptionOnly(itemId: string, attempt: number, problem: ErrorCode): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "caption", itemId, delays: SHORT, work: () => stages.readCaptionOnly(itemId, attempt, problem), giveUp: () => problem });
}
readCaptionOnly.maxRetries = SHORT.length;

async function research(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "research", itemId, delays: SHORT, work: (lastTry) => stages.research(itemId, attempt, lastTry), giveUp: () => "stop" });
}
research.maxRetries = SHORT.length;

async function explain(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "explain", itemId, delays: SHORT, work: () => stages.explain(itemId, attempt), giveUp: () => "stop" });
}
explain.maxRetries = SHORT.length;

async function settle(itemId: string, attempt: number, problem: ErrorCode): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "settle", itemId, delays: LONG, work: () => stages.settle(itemId, attempt, problem), giveUp: () => "stop" });
}
settle.maxRetries = LONG.length;

async function reply(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "reply", itemId, delays: LONG, work: () => stages.reply(itemId, attempt), giveUp: () => "stop" });
}
reply.maxRetries = LONG.length;

async function cleanUp(itemId: string, attempt: number): Promise<stages.StageResult> {
  "use step";
  return stages.runStage<stages.StageResult>({ name: "clean_up", itemId, delays: LONG, work: () => stages.cleanUp(itemId, attempt), giveUp: () => "stop" });
}
cleanUp.maxRetries = LONG.length;
