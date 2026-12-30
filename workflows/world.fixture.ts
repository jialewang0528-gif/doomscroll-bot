import pg from "pg";
import { getHookByToken, getRun } from "workflow/api";
import { db } from "../src/db.ts";
import { saveToken } from "../src/instagram/token.ts";
import { startProcessing } from "../src/start.ts";

export const OWNER_ID = "1234567890";
export const VIDEO_URL = "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1";
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
export const READING = {
  title: "Try acme/tool", summary: "It shows a tool.", speech: "you need this tool", onScreenText: "github.com/acme/tool",
  steps: ["clone it"], mentions: [{ name: "Cursor", kind: "tool", urlSeen: null }],
};
export const REPO = {
  full_name: "acme/tool", name: "tool", owner: { login: "acme" }, description: "d", stargazers_count: 5000, forks_count: 300, created_at: "2020-01-01T00:00:00Z",
  pushed_at: "2026-12-01T00:00:00Z", license: { spdx_id: "MIT" }, archived: false, fork: false,
};

export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

type Node = { is_video: boolean; display_url: string; video_url?: string };
const picture = (name: string): Node => ({ is_video: false, display_url: `https://scontent.cdninstagram.com/${name}.jpg` });
const clip = (name: string): Node => ({ is_video: true, display_url: `https://scontent.cdninstagram.com/${name}.jpg`, video_url: `https://scontent.cdninstagram.com/${name}.mp4` });
/** What Instagram's public pages show, by the code in the link. */
export const POSTS: Record<string, { node: Node; children?: Node[]; caption?: string } | undefined> = {
  REEL001: { node: clip("reel"), caption: "Its own caption" },
  MUSIC01: { node: { ...clip("music"), video_url: undefined } as unknown as Node, caption: "With music" },
  SLIDES1: { node: picture("one"), children: [picture("one"), clip("two"), picture("three")], caption: "Three good tools for your next project" },
};
export function embedPage(post: (typeof POSTS)[string], code = Object.keys(POSTS).find((key) => POSTS[key] === post)): Response {
  if (!post) return new Response("<html>gone</html>", { headers: { "content-type": "text/html" } });
  const data = { context: {}, gql_data: { shortcode_media: { shortcode: code, ...post.node,
    edge_media_to_caption: { edges: post.caption ? [{ node: { text: post.caption } }] : [] },
    ...(post.children && { edge_sidecar_to_children: { edges: post.children.map((node) => ({ node })) } }) } } };
  return new Response(`<html><script>x({"contextJSON":${JSON.stringify(JSON.stringify(data))},"other":1})</script></html>`, { headers: { "content-type": "text/html" } });
}

type Handler = (url: URL, body: string) => Response | null;
export type World = ReturnType<typeof createWorld>;

export const geminiAnswer = (value: unknown, sources: string[] = []) => Response.json({
  status: "completed",
  steps: [{ type: "model_output", content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value), annotations: sources.map((url) => ({ type: "url_citation", url })) }] }],
});

/**
 * Fake versions of every outside service, behind one fetch, with every request written down.
 * An "effect" is one request or one database statement. A test can act at any of them.
 */
export function createWorld() {
  const world = {
    blobs: new Map<string, Buffer>(),
    messages: [] as { to: string; text: string }[],
    requests: [] as URL[],
    asks: [] as string[],
    /** Return a response to replace the normal one, or null. */
    override: (() => null) as Handler,
    /** Called around every effect while the workflow runs. Throwing is a crash at that point. */
    onEffect: null as null | ((effect: { index: number; when: "before" | "after"; inTransaction: boolean; url: URL | null; /** The request body or the SQL. */ body: string }) => Promise<void>),
    effects: 0,
  };

  async function answer(url: URL, init: RequestInit | undefined): Promise<Response> {
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.hostname === "generativelanguage.googleapis.com") world.asks.push(body);
    const replaced = world.override(url, body);
    if (replaced) return replaced;
    if (url.href === VIDEO_URL) return new Response(MP4, { headers: { "content-type": "video/mp4" } });
    if (url.hostname === "vercel.com" && url.pathname.startsWith("/api/blob")) return blobApi(url, init);
    if (url.hostname === "teststore.private.blob.vercel-storage.com") {
      const found = world.blobs.get(url.pathname.slice(1));
      return found ? new Response(new Uint8Array(found), { headers: { "content-type": "video/mp4" } }) : new Response("", { status: 404 });
    }
    if (url.hostname === "generativelanguage.googleapis.com") {
      if (body.includes("google_search")) return geminiAnswer("Cursor is an editor.", ["https://cursor.com/"]);
      return geminiAnswer(body.includes('"howToUse"') ? { howToUse: "Follow its README." } : READING);
    }
    if (url.hostname === "www.instagram.com") return embedPage(POSTS[url.pathname.split("/")[2]!]);
    if (url.hostname === "scontent.cdninstagram.com") {
      const video = url.pathname.endsWith(".mp4");
      return new Response(new Uint8Array(video ? MP4 : JPEG), { headers: { "content-type": video ? "video/mp4" : "image/jpeg" } });
    }
    if (url.hostname === "api.github.com") {
      if (url.pathname === "/repos/acme/tool") return Response.json(REPO);
      if (url.pathname.startsWith("/users/")) return Response.json({ created_at: "2015-01-01T00:00:00Z" });
      if (url.pathname === "/search/repositories") return Response.json({ items: [] });
      return Response.json({}, { status: 404 });
    }
    if (url.hostname === "graph.facebook.com") {
      const sent = JSON.parse(body) as { recipient: { id: string }; message: { text: string } };
      world.messages.push({ to: sent.recipient.id, text: sent.message.text });
      return Response.json({ message_id: "m" });
    }
    throw new Error(`Unexpected request to ${url.host}`);
  }

  async function blobApi(url: URL, init: RequestInit | undefined): Promise<Response> {
    if (init?.method === "PUT") {
      const pathname = url.searchParams.get("pathname")!;
      world.blobs.set(pathname, Buffer.from(await new Response(init.body ?? null).arrayBuffer()));
      return Response.json({ url: "u", downloadUrl: "d", pathname, contentType: "video/mp4", contentDisposition: "", etag: "e" });
    }
    for (const path of (JSON.parse(String(init?.body)) as { urls: string[] }).urls) world.blobs.delete(path);
    return Response.json({});
  }

  async function effect<T>(url: URL | null, body: string, inTransaction: boolean, run: () => Promise<T>): Promise<T> {
    const hook = world.onEffect;
    if (!hook) return run();
    const index = world.effects++;
    await hook({ index, when: "before", inTransaction, url, body });
    const result = await run();
    await hook({ index, when: "after", inTransaction, url, body });
    return result;
  }

  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    world.requests.push(url);
    return effect(url, typeof init?.body === "string" ? init.body : "", false, async () => answer(url, init));
  };

  // The workflow runs from its own bundle, but shares this one copy of pg.
  const realQuery = pg.Client.prototype.query;
  const open = new WeakSet<object>();
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : "";
    if (sql === "BEGIN") open.add(this);
    const callback = typeof args.at(-1) === "function" ? (args.pop() as (error: unknown, result?: unknown) => void) : null;
    const done = effect(null, sql, open.has(this) && sql !== "BEGIN", async () => {
      const result: unknown = await Reflect.apply(realQuery, this, args);
      if (sql === "COMMIT" || sql === "ROLLBACK") open.delete(this);
      return result;
    });
    if (!callback) return done;
    done.then((result) => callback(null, result), (error: unknown) => callback(error));
    return undefined;
  } as typeof pg.Client.prototype.query;

  return Object.assign(world, {
    restore() {
      globalThis.fetch = realFetch;
      pg.Client.prototype.query = realQuery;
    },
  });
}

/** Every model may be asked in one round, and the best one always is. */
export const isFirstModel = (body: string) => body.includes('"model":"gemini-3.8-flash"');

export async function resetDatabase(): Promise<void> {
  Object.assign(process.env, { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_teststore_fake", VERCEL_BLOB_RETRIES: "0", STAGE_RETRY_DELAY_MS: "0", SLOW_NOTICE_MS: "60000" });
  await db().query("TRUNCATE items, item_messages, replies, owner, settings");
  await db().query("INSERT INTO owner (sender_id) VALUES ($1)", [OWNER_ID]);
  await saveToken("test-instagram-token-value", null);
}

export async function addItem(fields: { sourceUrl?: string | null; caption?: string | null } = {}): Promise<string> {
  const { sourceUrl = VIDEO_URL, caption = "My caption" } = fields;
  const key = crypto.randomUUID();
  const { rows } = await db().query<{ id: string }>(
    "INSERT INTO items (mid, attachment_index, content_key, kind, source_url, caption, sent_at) VALUES ($1, 0, $1, 'ig_reel', $2, $3, now()) RETURNING id",
    [key, sourceUrl, caption]);
  return rows[0]!.id;
}

export type Row = {
  status: string; attempt: number; partial: boolean; blob_path: string | null; error_code: string | null; search_text: string;
  analysis: { title: string; speech: string; summary: string } | null;
  research: { findings: { mention: string; match: string; webSummary: string | null }[]; howToUse: string | null } | null;
};
export async function readItem(id: string): Promise<Row | undefined> {
  return (await db().query<Row>("SELECT * FROM items WHERE id = $1", [id])).rows[0];
}

export async function finish(itemId: string, attempt = 1): Promise<void> {
  const hook = await getHookByToken(`reel:${itemId}:${attempt}`);
  await getRun(hook.runId).returnValue;
}

export async function run(itemId: string, attempt = 1): Promise<void> {
  await startProcessing(itemId, attempt);
  await finish(itemId, attempt);
}

/** Counts the requests and statements of one clean run, so a test can stop at each of them. */
export async function countEffects(world: World, fields?: Parameters<typeof addItem>[0]): Promise<number> {
  const id = await addItem(fields);
  world.onEffect = async () => {};
  await run(id);
  const total = world.effects;
  startOver(world);
  return total;
}

export function startOver(world: World): void {
  world.effects = 0;
  world.onEffect = null;
  world.messages.length = 0;
  world.blobs.clear();
}

/** The statement that decides to send a reply. An unsend before it stops the reply. After it, the reply is on its way. */
export const decidesReply = (sql: string) => sql.includes("CROSS JOIN owner");
export const isGemini = (url: URL) => url.hostname === "generativelanguage.googleapis.com";
export const down = () => new Response("", { status: 503 });
