import type { IncomingEvent, IncomingItem } from "../types.ts";

type Fields = Record<string, unknown>;
type Message = { mid: string; sentAt: Date };
/** Why something was not read, as a safe code for the log. */
export type Dropped = "wrong_account_id" | "echo" | "no_message";

const KINDS: Partial<Record<string, IncomingItem["kind"]>> = {
  ig_reel: "ig_reel", reel: "ig_reel", ig_post: "ig_post", post: "ig_post", share: "ig_post", video: "video", image: "image",
};
const PAGE_HOSTS = new Set(["instagram.com", "www.instagram.com", "m.instagram.com"]);
// An optional username may come first. "share" links carry a different code, and "audio" is not a reel.
const PAGE_PATH = /^\/(?:(?!share\/)[\w.]+\/)?(reels?|p|tv)\/(?!audio\/)([\w-]{5,64})(?![\w-])/;
const PAGE_IN_TEXT = /(?<![\w./@-])(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/[^\s<>"']+/gi;
const YEAR_2100 = 4_102_444_800_000;

/** JSON.parse that keeps whole numbers above 2^53 as exact strings. Meta sends some IDs as bare numbers. */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    return typeof value === "number" && !Number.isSafeInteger(value) && source && /^\d+$/.test(source) ? source : value;
  });
}

/**
 * Turns a verified webhook body into events, in order. Never throws.
 * An `items` event with no items means "a message arrived that we cannot read", so the owner can be told.
 * Pass `dropped` to learn why anything else was left out.
 */
export function parseEvents(body: unknown, accountId: string, dropped = new Set<Dropped>()): IncomingEvent[] {
  return asList(asFields(body).entry).flatMap((rawEntry) => {
    const entry = asFields(rawEntry);
    if (asId(entry.id) !== accountId) {
      dropped.add("wrong_account_id");
      return [];
    }
    const changes = asList(entry.changes).map(asFields).filter((change) => change.field === "messages");
    return [...asList(entry.messaging), ...changes.map((change) => change.value)]
      .map((raw) => readMessaging(asFields(raw), accountId))
      .filter((event) => {
        if (typeof event === "string") dropped.add(event);
        return typeof event !== "string";
      });
  });
}

function readMessaging(messaging: Fields, accountId: string): IncomingEvent | Dropped {
  const senderId = asId(asFields(messaging.sender).id);
  const recipientId = asId(asFields(messaging.recipient).id);
  const message = asFields(messaging.message);
  const mid = asText(message.mid);
  if (senderId === accountId || message.is_echo || message.is_self || messaging.is_self) return "echo";
  if (recipientId !== accountId) return "wrong_account_id";
  // Postgres cannot index a very long key, and a permanent error would make Meta retry it forever.
  if (!senderId || !mid || Buffer.byteLength(mid) > 1000) return "no_message";
  if (message.is_deleted) return { type: "deleted", senderId, mid };

  const sentAt = asDate(messaging.timestamp);
  const text = asText(message.text);
  const attachments = asList(message.attachments);
  const items = mergeSame([
    ...attachments.map((raw, index) => readAttachment(asFields(raw), index, { mid, sentAt })).filter((item) => item !== null),
    ...readLinks(text ?? "", attachments.length, { mid, sentAt }),
  ]);
  // Meta's own note to the business about the chat. The person sent nothing.
  if (message.admin_text && !text && attachments.length === 0) return "no_message";
  const unreadable = message.is_unsupported || attachments.length > 0 || !text;
  if (items.length > 0 || unreadable) return { type: "items", senderId, items, text, mid, sentAt };
  return { type: "text", senderId, mid, text, sentAt };
}

function readAttachment(attachment: Fields, attachmentIndex: number, message: Message): IncomingItem | null {
  const type = typeof attachment.type === "string" ? attachment.type : "";
  const kind = Object.hasOwn(KINDS, type) ? KINDS[type] : undefined;
  if (!kind) return null;
  const payload = asFields(attachment.payload);
  const url = asHttpsUrl(payload.url);
  const page = url && readPage(url);
  const videoId = asId(payload.reel_video_id);
  // Meta sends a video for some posts and just their page for others, and this shows if that changes. The id is Meta's own number for a public reel.
  if (page) console.warn("post_without_media", type, Object.keys(payload).filter((name) => /^[a-z_]{1,40}$/.test(name)).sort().join(), videoId ?? "no_id");
  const mediaId = videoId ?? asId(payload.ig_post_media_id) ?? asId(payload.id) ?? (url && assetId(url));
  return {
    ...message,
    attachmentIndex,
    contentKey: page ? page.contentKey : mediaId ? `media:${mediaId}` : `mid:${message.mid}:${attachmentIndex}`,
    kind: type === "share" && (videoId || page?.isReel) ? "ig_reel" : kind,
    sourceUrl: page ? page.url : (url?.href ?? null),
    caption: asText(payload.title),
  };
}

function readLinks(text: string, firstIndex: number, message: Message): IncomingItem[] {
  return [...text.matchAll(PAGE_IN_TEXT)]
    .map(([match]) => asHttpsUrl(match.replace(/^(?:https?:\/\/)?/i, "https://")))
    .map((url) => url && readPage(url))
    .filter((page) => page !== null)
    .map((page, offset) => ({
      ...message, attachmentIndex: firstIndex + offset, contentKey: page.contentKey,
      kind: "link" as const, sourceUrl: page.url, caption: null,
    }));
}

/** The shortcode names a reel however its link was written, so tracking parameters are dropped. */
function readPage(url: URL): { contentKey: string; url: string; isReel: boolean } | null {
  if (!PAGE_HOSTS.has(url.hostname)) return null;
  const [, section, code] = PAGE_PATH.exec(url.pathname) ?? [];
  if (!section || !code) return null;
  const isReel = section.startsWith("reel");
  return { contentKey: `ig:${code}`, url: `https://www.instagram.com/${isReel ? "reel" : "p"}/${code}/`, isReel };
}

function assetId(url: URL): string | null {
  return /^\d{1,30}(?!\d)/.exec(url.searchParams.get("asset_id") ?? "")?.[0] ?? null;
}

/** Meta has sent one post as both `share` and `ig_post`. Keep the first, with whatever details either one has. */
function mergeSame(items: IncomingItem[]): IncomingItem[] {
  const byKey = new Map<string, IncomingItem>();
  for (const item of items) {
    const first = byKey.get(item.contentKey);
    byKey.set(item.contentKey, first
      ? { ...first, sourceUrl: first.sourceUrl ?? item.sourceUrl, caption: first.caption ?? item.caption }
      : item);
  }
  return [...byKey.values()];
}

function asFields(value: unknown): Fields {
  return typeof value === "object" && value !== null ? (value as Fields) : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asId(value: unknown): string | null {
  const id = Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === "string" && /^\d{1,30}$/.test(id) ? id : null;
}

/** Postgres text cannot hold NUL, and one would make the save fail on every retry. */
function asText(value: unknown): string | null {
  return typeof value === "string" ? value.replaceAll("\0", "").trim() || null : null;
}

function asHttpsUrl(value: unknown): URL | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" ? url : null;
}

/** Milliseconds normally, seconds in Meta's test button. */
function asDate(value: unknown): Date {
  const time = Number(typeof value === "string" || typeof value === "number" ? value : NaN);
  const ms = time < 100_000_000_000 ? time * 1000 : time;
  return ms >= 1 && ms < YEAR_2100 ? new Date(ms) : new Date();
}
