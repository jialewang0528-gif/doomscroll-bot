import { config } from "../../../src/config.ts";
import { within } from "../../../src/ingest/deadline.ts";
import { deleteOrphanVideos, restartStuck, startWaiting } from "../../../src/ingest/daily.ts";
import { sameSecret } from "../../../src/ingest/signature.ts";
import { sendReply } from "../../../src/instagram/send.ts";
import { checkToken } from "../../../src/instagram/token.ts";
import { deleteVideo } from "../../../src/media/store.ts";
import { startProcessing } from "../../../src/start.ts";

export const maxDuration = 300;
/** Four jobs fit in the limit even if each one is cut off. Every job can stop anywhere and go on tomorrow. */
const JOB_MS = 60_000;

/** In order: a stuck item has to be put back before the waiting ones are started. */
const JOBS: Record<string, () => Promise<void>> = {
  check_token: checkToken,
  restart_stuck: async () => {
    for (const { key, to, text } of await restartStuck()) await sendReply(key, to, text);
  },
  start_waiting: () => startWaiting(startProcessing),
  delete_videos: () => deleteOrphanVideos(deleteVideo),
};

export async function GET(request: Request): Promise<Response> {
  if (!sameSecret(request.headers.get("authorization") ?? "", `Bearer ${config().CRON_SECRET}`)) {
    return new Response(null, { status: 401 });
  }
  const failed: string[] = [];
  for (const [name, job] of Object.entries(JOBS)) {
    try {
      await within(JOB_MS, job());
    } catch (error) {
      failed.push(name);
      console.error(`daily_${name}_failed`, codeOf(error));
    }
  }
  return Response.json({ failed }, { status: failed.length > 0 ? 500 : 200 });
}

/** Our own errors are short codes. Anything else may quote a value, so it is not logged. */
function codeOf(error: unknown): string {
  return error instanceof Error && /^[a-z_]{1,60}$/.test(error.message) ? error.message : "unexpected";
}
