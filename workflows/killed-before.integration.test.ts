import { expect, test } from "vitest";
import { killableRuns } from "./killed.fixture.ts";

const { killEverywhere } = killableRuns();

test("a process killed before any single request or statement still ends well", { timeout: 120_000 }, async () => {
  const { effects, results } = await killEverywhere("before");
  expect(effects).toBeGreaterThan(20);
  expect(results).toHaveLength(effects);
  for (const { point, ...result } of results) {
    expect(result, point).toMatchObject({ kills: 1, claims: 1, videosLeft: [], item: { status: "ready", partial: false, blob_path: null } });
    expect(result.videoReads, point).toBeLessThanOrEqual(2);
    // One reply can be lost, between its claim and Meta. It is never sent twice.
    expect(result.answers.length, point).toBeLessThanOrEqual(1);
    for (const { webSummary } of result.item.research!.findings) expect(webSummary ?? "", point).not.toContain("Not checked");
  }
});
