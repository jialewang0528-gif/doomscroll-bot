import * as z from "zod";

/** One reel, post or video found inside a DM. */
export type IncomingItem = {
  mid: string;
  attachmentIndex: number;
  /** Same reel sent twice gives the same key. */
  contentKey: string;
  kind: "ig_reel" | "ig_post" | "video" | "image" | "link";
  sourceUrl: string | null;
  caption: string | null;
  sentAt: Date;
};

/** What a verified webhook body contains, in order. Echoes and unknown events are dropped. */
export type IncomingEvent =
  | { type: "items"; senderId: string; items: IncomingItem[]; text: string | null; mid: string; sentAt: Date }
  | { type: "text"; senderId: string; mid: string; text: string; sentAt: Date }
  | { type: "deleted"; senderId: string; mid: string };

export const Mention = z.object({
  name: z.string().max(200),
  kind: z.enum(["github_repo", "tool", "website", "other"]),
  /** Exactly as seen or heard. Untrusted: never fetched. */
  urlSeen: z.string().max(500).nullable(),
});

export const Analysis = z.object({
  title: z.string().max(120),
  summary: z.string().max(2000),
  speech: z.string().max(30_000),
  onScreenText: z.string().max(15_000),
  steps: z.array(z.string().max(500)).max(30),
  mentions: z.array(Mention).max(15),
});
export type Analysis = z.infer<typeof Analysis>;

export const RepoFacts = z.object({
  fullName: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  stars: z.number(),
  forks: z.number(),
  createdAt: z.string(),
  pushedAt: z.string(),
  license: z.string().nullable(),
  archived: z.boolean(),
  isFork: z.boolean(),
  ownerCreatedAt: z.string().nullable(),
  /** Plain signals such as "Created 6 days ago". Never the word "safe". */
  signals: z.array(z.string()),
});

export const Research = z.object({
  findings: z.array(
    z.object({
      mention: z.string(),
      match: z.enum(["confirmed", "likely", "uncertain", "not_found"]),
      repos: z.array(RepoFacts).max(3),
      webSummary: z.string().nullable(),
      sources: z.array(z.string()).max(10),
    }),
  ),
  howToUse: z.string().max(3000).nullable(),
});
export type Research = z.infer<typeof Research>;

export type ItemStatus = "received" | "processing" | "ready" | "failed";

/**
 * Why a reel was not read in full, as stored in `items.error_code`. Set when it failed and when it is partial.
 * link: he pasted a link. page: Instagram passed on only a link. gone: Instagram refused the video.
 * one_image: a post arrived as a single image, and may have more slides. cover: a video in it could not be had, so its cover
 * was read. With any other reason, a partial item has only what the caption says.
 */
export type ErrorCode = "link" | "page" | "gone" | "too_large" | "one_image" | "cover" | "quota" | "unreadable" | "internal";
