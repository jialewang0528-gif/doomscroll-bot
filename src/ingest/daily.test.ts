import { beforeEach, describe, expect, test, vi } from "vitest";
import { db } from "../db.ts";
import { dm, OWNER, reel, T0 } from "./payloads.fixture.ts";
import { deliver, everyRow, fakeRunner, items, reset } from "./testkit.fixture.ts";

const mocks = vi.hoisted(() => ({
  startProcessing: vi.fn<(itemId: string, attempt: number) => Promise<void>>(),
  sendReply: vi.fn<(key: string, to: string, text: string) => Promise<void>>(),
  checkToken: vi.fn<() => Promise<void>>(),
  deleteVideo: vi.fn<(path: string) => Promise<void>>(),
  list: vi.fn(),
}));
vi.mock("../start.ts", () => ({ startProcessing: mocks.startProcessing }));
vi.mock("../instagram/send.ts", () => ({ sendReply: mocks.sendReply }));
vi.mock("../instagram/token.ts", () => ({ checkToken: mocks.checkToken }));
vi.mock("../media/store.ts", () => ({ deleteVideo: mocks.deleteVideo }));
vi.mock("@vercel/blob", () => ({ list: mocks.list }));
const { GET } = await import("../../app/api/daily/route.ts");
const { deleteOrphanVideos, restartStuck, startWaiting } = await import("./daily.ts");

const errors = vi.spyOn(console, "error").mockImplementation(() => {});
const HOUR = 60 * 60 * 1000;
const share = (n: number) => dm(`m${n}`, { attachments: [reel(String(n))] }, { at: T0 + n });
const age = (hours: number) => db().query("UPDATE items SET updated_at = now() - $1 * interval '1 hour'", [hours]);
const nextDay = () => db().query("UPDATE settings SET updated_at = updated_at - interval '1 day' WHERE key LIKE 'run:%'");
const run = (secret = "Bearer test-cron-secret-value") => GET(new Request("https://app.example/api/daily", { headers: { authorization: secret } }));
const videos = (...blobs: [path: string, hoursOld: number][]) => mocks.list.mockResolvedValue({
  hasMore: false, blobs: blobs.map(([pathname, hours]) => ({ pathname, uploadedAt: new Date(Date.now() - hours * HOUR) })),
});

beforeEach(async () => {
  await reset();
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(undefined as never);
  videos();
  errors.mockClear();
});

describe("waiting items", () => {
  test("held items start the next day, oldest first, up to the cap", async () => {
    await reset({ cap: 2 });
    const { runs, start } = fakeRunner();
    for (let n = 0; n < 7; n++) await deliver(start, share(n));
    const ids = (await items()).map((item) => `${item.id}:1`);
    expect(runs).toEqual(ids.slice(0, 2));
    await startWaiting(start);
    expect(runs).toHaveLength(2);
    await nextDay();
    await db().query("UPDATE items SET status = 'ready' WHERE id::text || ':1' = ANY($1)", [runs]);
    await startWaiting(start);
    expect(runs).toEqual(ids.slice(0, 4));
  });

  test("an item whose start was never confirmed is started, and an existing run is not repeated", async () => {
    const { runs, start } = fakeRunner();
    await deliver(async () => { throw new Error("crash"); }, share(1)).catch(() => {});
    await startWaiting(start);
    await startWaiting(start);
    expect(runs).toHaveLength(1);
  });

  test("two daily jobs and new messages at once stay within the cap", async () => {
    await reset({ cap: 3 });
    const { runs, start } = fakeRunner();
    const held = async () => { throw new Error("crash"); };
    for (let n = 0; n < 3; n++) await deliver(held, share(n)).catch(() => {});
    await db().query("DELETE FROM settings");
    await Promise.all([startWaiting(start), startWaiting(start), ...[4, 5, 6, 7].map((n) => deliver(start, share(n)))]);
    expect(runs).toHaveLength(3);
  });

  test("one item that cannot start does not block the next", async () => {
    const { runs, start } = fakeRunner();
    for (const n of [1, 2]) await deliver(async () => { throw new Error("crash"); }, share(n)).catch(() => {});
    let calls = 0;
    await expect(startWaiting(async (id, attempt) => { if (++calls === 1) throw new Error("x"); await start(id, attempt); })).rejects.toThrow("start_waiting_incomplete");
    expect(runs).toHaveLength(1);
  });

  test("old cap records are cleaned up", async () => {
    await deliver(fakeRunner().start, share(1));
    await db().query("UPDATE settings SET expires_at = now() - interval '1 hour'; UPDATE items SET status = 'ready'");
    await startWaiting(fakeRunner().start);
    expect((await everyRow()).settings).toEqual([]);
  });
});

describe("stuck items", () => {
  test("a dead run gets a new attempt number, because its old one already exists", async () => {
    const { runs, start } = fakeRunner();
    await deliver(start, share(1));
    await db().query("UPDATE items SET status = 'processing'");
    await age(7);
    expect(await restartStuck()).toEqual([]);
    await startWaiting(start);
    const [item] = await items();
    expect(item).toMatchObject({ status: "received", attempt: 2 });
    expect(runs).toEqual([`${item.id}:1`, `${item.id}:2`]);
  });

  test("a run that is still working, and finished items, are left alone", async () => {
    await deliver(fakeRunner().start, share(1));
    for (const [status, hours] of [["processing", 5], ["ready", 100], ["received", 100]] as const) {
      await db().query("UPDATE items SET status = $1", [status]);
      await age(hours);
      await restartStuck();
      expect(await items()).toMatchObject([{ status, attempt: 1 }]);
    }
  });

  test("the third dead attempt ends as failed, with a reason and one line to the owner", async () => {
    await deliver(fakeRunner().start, share(1));
    await db().query("UPDATE items SET status = 'processing', attempt = 3");
    await age(7);
    const [item] = await items();
    expect(await restartStuck()).toMatchObject([{ key: `stuck:${item.id}:3`, to: OWNER }]);
    expect(await items()).toMatchObject([{ status: "failed", error_code: "internal", attempt: 3 }]);
    expect(await restartStuck()).toEqual([]);
  });
});

describe("leftover videos", () => {
  test("only videos of unfinished items, and brand new ones, are kept", async () => {
    for (const n of [1, 2, 3]) await deliver(fakeRunner().start, share(n));
    const [working, done, unsent] = (await items()).map((item) => item.id as string);
    await db().query("UPDATE items SET status = 'processing' WHERE id = $1", [working]);
    await db().query("UPDATE items SET status = 'ready', blob_path = 'reels/' || id || '/1' WHERE id = $1", [done]);
    await deliver(fakeRunner().start, dm("m3", { is_deleted: true }));
    videos([`reels/${working}/1`, 5], [`reels/${done}/1`, 5], [`reels/${unsent}/1`, 5], ["reels/unknown/1", 0.5]);
    await deleteOrphanVideos(mocks.deleteVideo);
    expect(mocks.deleteVideo.mock.calls.flat()).toEqual([`reels/${done}/1`, `reels/${unsent}/1`]);
    expect((await items()).map((item) => item.blob_path)).toEqual([null, null]);
  });

  test("every page is read, and one failed delete does not stop the others", async () => {
    const page = (name: string, cursor?: string) => ({ hasMore: Boolean(cursor), cursor, blobs: [{ pathname: name, uploadedAt: new Date(0) }] });
    mocks.list.mockReset().mockResolvedValueOnce(page("reels/a/1", "next")).mockResolvedValueOnce(page("reels/b/1"));
    mocks.deleteVideo.mockRejectedValueOnce(new Error("storage down"));
    await expect(deleteOrphanVideos(mocks.deleteVideo)).rejects.toThrow("delete_videos_incomplete");
    expect(mocks.deleteVideo.mock.calls.flat()).toEqual(["reels/a/1", "reels/b/1"]);
    expect(mocks.list.mock.calls[1]![0]).toMatchObject({ cursor: "next", prefix: "reels/" });
  });
});

describe("the daily route", () => {
  test("without the exact secret nothing runs", async () => {
    for (const secret of ["", "Bearer", "Bearer wrong", "test-cron-secret-value", "bearer test-cron-secret-value"]) {
      expect((await run(secret)).status).toBe(401);
    }
    expect((await GET(new Request("https://app.example/api/daily"))).status).toBe(401);
    expect(mocks.checkToken).not.toHaveBeenCalled();
  });

  test("a stuck item is put back and started in the same run", async () => {
    await deliver(fakeRunner().start, share(1));
    await db().query("UPDATE items SET status = 'processing'");
    await age(7);
    const response = await run();
    expect([response.status, await response.json()]).toEqual([200, { failed: [] }]);
    expect(mocks.startProcessing.mock.calls).toEqual([[(await items())[0].id, 2]]);
  });

  test("each job failing still lets the others run, is reported, and leaks nothing", async () => {
    await deliver(async () => { throw new Error("crash"); }, share(1)).catch(() => {});
    await db().query("INSERT INTO items (mid, attachment_index, content_key, kind, sent_at, status, attempt, updated_at) VALUES ('old', 0, 'old', 'link', now(), 'processing', 3, now() - interval '1 day')");
    videos(["reels/x/1", 5]);
    mocks.checkToken.mockRejectedValue(new Error("instagram_token_rejected"));
    mocks.sendReply.mockRejectedValue(new Error("secret https://host/?token=abc"));
    mocks.startProcessing.mockRejectedValue(new Error("x"));
    mocks.deleteVideo.mockRejectedValue(new Error("x"));
    const response = await run();
    expect([response.status, await response.json()]).toEqual([500, { failed: ["check_token", "restart_stuck", "start_waiting", "delete_videos"] }]);
    expect(mocks.startProcessing).toHaveBeenCalledTimes(1);
    expect(mocks.deleteVideo).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls).toContainEqual(["daily_check_token_failed", "instagram_token_rejected"]);
    expect(errors.mock.calls).toContainEqual(["daily_restart_stuck_failed", "unexpected"]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("abc");
  });
});
