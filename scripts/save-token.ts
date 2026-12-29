import { config } from "../src/config.ts";
import { saveToken } from "../src/instagram/token.ts";
import { accountName, readSecret, runScript, Stop, tokenExpiry, type Say } from "./common.ts";

/** Nothing is saved until Meta has said the token works for the right app and account. */
export async function checkAndSaveToken(token: string, say: Say): Promise<void> {
  try {
    if (!/^[\w|.-]{20,}$/.test(token)) throw new Stop("That is not a whole token. Copy all of it and run this again.");
    const expiresAt = await tokenExpiry(token);
    const name = await accountName(token);
    config();
    await saveToken(token, expiresAt);
    say(expiresAt
      ? `Saved. This token is for ${name} and expires on ${expiresAt.toISOString().slice(0, 10)}. Make and save a new one before then.`
      : `Saved. This token is for ${name} and does not expire.`);
  } catch (error) {
    throw error instanceof Stop ? new Stop(`Nothing was saved. ${error.message}`) : error;
  }
}

if (import.meta.main) {
  await runScript(async () => {
    if (process.argv.length > 2) {
      throw new Stop("Do not type the token after the command: it stays in your terminal's history. Generate a new one, then run this with nothing after it and paste the token when asked.");
    }
    await checkAndSaveToken(await readSecret("Paste the Instagram token, then press Enter (it stays hidden): "), console.log);
  });
}
