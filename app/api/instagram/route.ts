import { after } from "next/server";
import { config } from "../../../src/config.ts";
import { readBody } from "../../../src/ingest/body.ts";
import { within } from "../../../src/ingest/deadline.ts";
import { parseEvents, parseJson, type Dropped } from "../../../src/ingest/parse.ts";
import { receive, type Reply } from "../../../src/ingest/receive.ts";
import { safeCode } from "../../../src/ingest/safe-code.ts";
import { looksSigned, sameSecret, validSignature } from "../../../src/ingest/signature.ts";
import { sendReply } from "../../../src/instagram/send.ts";
import { startProcessing } from "../../../src/start.ts";

/**
 * Vercel passes on at most 4.5 MB and refuses the rest itself. Refusing anything smaller here would lose a whole batch,
 * because Meta would send the same one again until it gives up.
 */
const MAX_BODY_BYTES = 4.5 * 1024 * 1024;
/** Meta gives up at 5 seconds. Answering 500 before that gets the delivery sent again. */
const ANSWER_WITHIN_MS = 4000;

export const maxDuration = 60;

/** Meta's one-time check that this address is ours. */
export async function GET(request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const challenge = query.get("hub.challenge") ?? "";
  const verified = query.get("hub.mode") === "subscribe"
    && sameSecret(query.get("hub.verify_token") ?? "", config().META_VERIFY_TOKEN)
    && /^\d{1,100}$/.test(challenge);
  return verified ? new Response(challenge, { headers: { "content-type": "text/plain" } }) : new Response(null, { status: 403 });
}

export async function POST(request: Request): Promise<Response> {
  try {
    return new Response(null, { status: await within(ANSWER_WITHIN_MS, handle(request)) });
  } catch (error) {
    console.error("webhook_not_saved", safeCode(error));
    return new Response(null, { status: 500 });
  }
}

async function handle(request: Request): Promise<number> {
  const signature = request.headers.get("x-hub-signature-256");
  if (!looksSigned(signature)) return 401;
  const body = await readBody(request, MAX_BODY_BYTES);
  if (!body) return 413;
  if (!validSignature(body, signature, config().META_APP_SECRET)) return 401;

  let json: unknown;
  try {
    json = parseJson(new TextDecoder().decode(body));
  } catch {
    // Meta signed these exact bytes, so a retry brings the same ones. Refusing them forever would only make Meta
    // turn the webhook off, and then every later reel is lost.
    console.error("webhook_invalid_json");
  }
  const dropped = new Set<Dropped>();
  const events = parseEvents(json, config().IG_ACCOUNT_ID, dropped);
  if (events.length === 0) console.warn("webhook_nothing_for_us", [...dropped].join() || "empty");
  const received = receive(events, startProcessing);
  // Registered before waiting: if the answer comes too late, the saving still finishes and its replies still go out.
  // A redelivery would not bring them back, because by then the message is known.
  // The replies go out at once, while the runs are still being started.
  after(received.then(({ replies, complete }) => Promise.all([sendAll(replies), complete]), () => {}));
  return (await (await received).complete) ? 200 : 500;
}

async function sendAll(replies: Reply[]): Promise<void> {
  for (const { key, to, text } of replies) {
    await sendReply(key, to, text).catch((error: unknown) => console.error("reply_not_sent", safeCode(error)));
  }
}
