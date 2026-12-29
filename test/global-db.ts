import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext { adminUrl: string }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") throw new Error("No free port");
  return address.port;
}

/** A real Postgres server for the whole test run, so locks and races are real. */
export default async function setup(project: TestProject) {
  const dir = await mkdtemp(join(tmpdir(), "doomscroll-bot-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"), user: "test", password: "test", port, persistent: false,
    onLog: () => {}, onError: () => {},
    // Otherwise the encoding comes from the shell, and text would not behave as it does in production.
    initdbFlags: ["--encoding=UTF8", "--locale-provider=builtin", "--locale=C.UTF-8"],
  });
  await server.initialise();
  await server.start();
  project.provide("adminUrl", `postgresql://test:test@127.0.0.1:${port}/postgres`);
  return async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  };
}
