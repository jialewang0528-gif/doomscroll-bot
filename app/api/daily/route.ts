import { config } from "../../../src/config.ts";
import { checkAccess, deleteOrphanVideos, finishEndings, restartStuck, startWaiting } from "../../../src/ingest/daily.ts";
import { within } from "../../../src/ingest/deadline.ts";
import { safeCode } from "../../../src/ingest/safe-code.ts";
import { sameSecret } from "../../../src/ingest/signature.ts";
import { sendReply } from "../../../src/instagram/send.ts";
import { checkToken } from "../../../src/instagram/token.ts";
import { deleteVideo } from "../../../src/media/store.ts";
import { startProcessing } from "../../../src/start.ts";
import { finish } from "../../../workflows/stages.ts";

export const maxDuration = 300;

/**
 * In order: a stuck item has to be put back before the waiting ones are started. The seconds add up to less than
 * maxDuration, so one job that hangs cannot keep the others from running. Each can stop anywhere and go on tomorrow.
 */
const JOBS: [name: string, seconds: number, job: () => Promise<void>][] = [
  ["check_token", 25, () => checkAccess(checkToken, sendReply)],
  ["restart_stuck", 10, restartStuck],
  ["finish_endings", 45, () => finishEndings(finish)],
  ["start_waiting", 170, () => startWaiting(startProcessing)],
  ["delete_videos", 40, () => deleteOrphanVideos(deleteVideo)],
];

export async function GET(request: Request): Promise<Response> {
  if (!sameSecret(request.headers.get("authorization") ?? "", `Bearer ${config().CRON_SECRET}`)) {
    return new Response(null, { status: 401 });
  }
  const failed: string[] = [];
  for (const [name, seconds, job] of JOBS) {
    try {
      await within(seconds * 1000, job());
    } catch (error) {
      failed.push(name);
      console.error(`daily_${name}_failed`, safeCode(error));
    }
  }
  return Response.json({ failed }, { status: failed.length > 0 ? 500 : 200 });
}
