import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { processReel } from "../workflows/process-reel.ts";

/**
 * Starts the run for one attempt at an item. Calling it again for the same attempt changes nothing.
 * An unclear start throws, and trying again with the same token is safe.
 */
export async function startProcessing(itemId: string, attempt: number): Promise<void> {
  try {
    // The token outlives the run, so a redelivery days later still cannot start a second one.
    await start(processReel, [itemId, attempt], { hook: { token: `reel:${itemId}:${attempt}`, minRetention: "30d" } });
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
  }
}
