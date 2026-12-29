import { createHash } from "node:crypto";
import * as z from "zod";

// Postgres keeps microseconds and JavaScript dates do not, so the time stays text. Losing them would skip or repeat rows.
const Time = z.string().regex(/^2\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/).refine(isRealTime);

const ListCursor = z.strictObject({ sentAt: Time, id: z.uuid() });
const SearchCursor = z.strictObject({ sentAt: Time, id: z.uuid(), rank: z.number().min(0), anyWord: z.boolean(), query: z.string() });
export type ListCursor = z.infer<typeof ListCursor>;
export type SearchCursor = z.infer<typeof SearchCursor>;

function isRealTime(text: string): boolean {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === text.slice(0, 19);
}

/** Ranks only compare within one query, so a search cursor is tied to its query. */
const fingerprint = (query: string) => createHash("sha256").update(query).digest("base64url").slice(0, 16);

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function decode<T>(schema: z.ZodType<T>, cursor: string): T | undefined {
  try {
    return schema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).data;
  } catch {
    // Not one of ours.
  }
}

export const encodeListCursor = ({ sentAt, id }: ListCursor) => encode({ sentAt, id });
export const decodeListCursor = (cursor: string) => decode(ListCursor, cursor);

export const encodeSearchCursor = (row: Omit<SearchCursor, "query">, query: string) =>
  encode({ sentAt: row.sentAt, id: row.id, rank: row.rank, anyWord: row.anyWord, query: fingerprint(query) });

export function decodeSearchCursor(cursor: string, query: string): SearchCursor | undefined {
  const parsed = decode(SearchCursor, cursor);
  return parsed?.query === fingerprint(query) ? parsed : undefined;
}
