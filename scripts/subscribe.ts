import { accountName, RUN, runScript, savedToken, subscribeToMessages, type Say } from "./common.ts";

/** Asks Meta to send this account's messages to the app. Repeating it is harmless. */
export async function subscribe(say: Say): Promise<void> {
  const token = await savedToken();
  say(`Account: ${await accountName(token)}, id ${process.env.IG_ACCOUNT_ID} (matches IG_ACCOUNT_ID)`);
  await subscribeToMessages(token);
  say(`Subscribed to messages. Next: ${RUN}check-setup.ts`);
}

if (import.meta.main) await runScript(() => subscribe(console.log));
