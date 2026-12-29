import { expect, test } from "vitest";
import { startProcessing } from "./start.ts";

test("a start that did not happen is an error, so the delivery is not confirmed to Meta", async () => {
  // Without the workflow compiler, the SDK refuses to start anything.
  await expect(startProcessing(crypto.randomUUID(), 1)).rejects.toThrow(/invalid workflow function/);
});
