/** Next runs this once when a server starts, so a missing setting is named in the log before any DM arrives. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { config } = await import("./src/config.ts");
  config();
}
