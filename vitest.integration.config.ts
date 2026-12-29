import { workflow } from "@workflow/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [workflow({ dataDir: ".workflow-data/runs", outDir: ".workflow-data/bundle" })],
  test: {
    include: ["src/**/*.integration.test.ts", "workflows/**/*.integration.test.ts"],
    globalSetup: ["test/global-db.ts"],
    setupFiles: ["test/setup-db.ts"],
    testTimeout: 60_000,
  },
});
