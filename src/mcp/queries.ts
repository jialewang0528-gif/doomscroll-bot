import type pg from "pg";
import type { ErrorCode, ItemStatus } from "../types.ts";
import type { ListCursor, SearchCursor } from "./cursor.ts";

export type ItemRow = {
  id: string;
  kind: string;
  status: ItemStatus;
  partial: boolean;
  error_code: ErrorCode | null;
  caption: string | null;
  source_url: string | null;
  analysis: unknown;
  research: unknown;
  /** UTC with microseconds, exact enough to page on. */
  sentAt: string;
  typed: string | null;
};
export type RankedRow = ItemRow & { rank: number };
export type TypedMessage = { text: string; sentAt: string };

export type ListFilter = {
  status?: ItemStatus | undefined;
  sentAfter?: string | undefined;
  sentBefore?: string | undefined;
  after?: ListCursor | undefined;
  limit: number;
};

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const within2Minutes = (one: string, other: string) =>
  `${one}.sent_at BETWEEN ${other}.sent_at - interval '2 minutes' AND ${other}.sent_at + interval '2 minutes'`;
/** The one message with a reel that typed message m belongs to: its own, or else the nearest, or else the earlier. */
const HOME = `(SELECT near.mid FROM item_messages near WHERE ${within2Minutes("near", "m")}
  ORDER BY near.mid = m.mid DESC, greatest(near.sent_at - m.sent_at, m.sent_at - near.sent_at), near.sent_at, near.mid LIMIT 1)`;
/**
 * What he typed with any copy of a reel. OFFSET 0 makes Postgres take the few notes near a copy first. Otherwise it
 * looks up the home of every note there is.
 */
const typedWith = (item: string) => `SELECT m.mid, m.text, m.sent_at FROM item_messages copy
  CROSS JOIN LATERAL (SELECT * FROM messages m WHERE ${within2Minutes("m", "copy")} OFFSET 0) m
  WHERE copy.item_id = ${item} AND copy.mid = ${HOME}`;
// blob_path, mid and the other internal columns are never selected, so they cannot leak.
const COLUMNS = `i.id, i.kind, i.status, i.partial, i.error_code, i.caption, i.source_url, i.analysis, i.research, ${utc("i.sent_at")} AS "sentAt",
  (SELECT string_agg(note.text, E'\\n' ORDER BY note.sent_at, note.mid) FROM (${typedWith("i.id")}) note) AS typed`;

export async function listItems(client: pg.PoolClient, filter: ListFilter): Promise<ItemRow[]> {
  const { rows } = await client.query<ItemRow>(
    `SELECT ${COLUMNS} FROM items i
     WHERE ($1::text IS NULL OR i.status = $1)
       AND ($2::timestamptz IS NULL OR i.sent_at >= $2)
       AND ($3::timestamptz IS NULL OR i.sent_at < $3)
       AND ($4::timestamptz IS NULL OR (i.sent_at <= $4 AND (i.sent_at < $4 OR i.id > $5::uuid)))
     ORDER BY i.sent_at DESC, i.id LIMIT $6`,
    [filter.status, filter.sentAfter, filter.sentBefore, filter.after?.sentAt, filter.after?.id, filter.limit],
  );
  return rows;
}

export async function getItem(client: pg.PoolClient, id: string): Promise<ItemRow | undefined> {
  return (await client.query<ItemRow>(`SELECT ${COLUMNS} FROM items i WHERE i.id = $1`, [id])).rows[0];
}

export async function getTyped(client: pg.PoolClient, id: string): Promise<TypedMessage[]> {
  const { rows } = await client.query<TypedMessage>(
    `SELECT note.text, ${utc("note.sent_at")} AS "sentAt" FROM (${typedWith("$1")}) note ORDER BY note.sent_at, note.mid LIMIT 20`, [id]);
  return rows;
}

const WORD = String.raw`[\p{L}\p{N}]+`;
const CJK = String.raw`[\u3040-\u30ff\u3400-\u9fff]`;
const COMPOUND = new RegExp(`${WORD}(?:[-._/@]+${WORD})+|[\\p{L}\\p{N}]*${CJK}[\\p{L}\\p{N}]*`, "gu");
const oneByOne = (text: string) => text.replace(new RegExp(CJK, "gu"), " $& ");
const spaced = (text: string) => oneByOne(text.replace(/[-._/@]+/g, " "));
const squashed = (text: string) => oneByOne(text.replace(/(?<=[\p{L}\p{N}])[-._]+(?=[\p{L}\p{N}])/gu, "").replace(/[/@]+/g, " "));

export const usesOperators = (query: string) => /"|(?:^|\s)-|(?:^|\s)or(?:\s|$)/i.test(query);

/**
 * Postgres keeps "owner/claude-code" and "Next.js" as one word each, so "claude-code" and "nextjs" miss them.
 * The query is tried three ways: compounds as phrases, compounds squashed, and a short query as one word.
 */
export function searchForms(query: string): [string, string, string] {
  const rewrite = (form: (text: string) => string) =>
    query.split('"').map((part, i) => (i % 2 === 1 ? form(part) : part.replace(COMPOUND, (name) => `"${form(name)}"`))).join('"');
  const words = query.match(new RegExp(WORD, "gu")) ?? [];
  return [rewrite(spaced), rewrite(squashed), !usesOperators(query) && words.length <= 3 ? words.join("") : ""];
}

// items.search and search_words() are in migrations/002_search.sql. One word can be in the reel and another in what
// he typed, so a reel with a matching note is checked against both together.
export const SEARCH = `
  WITH q AS MATERIALIZED (
    SELECT websearch_to_tsquery('english', $1) || websearch_to_tsquery('english', $2) || websearch_to_tsquery('english', $3) AS every_word,
           replace(plainto_tsquery('english', concat_ws(' ', $1, $2, $3))::text, '&', '|')::tsquery AS any_word
  ), wanted AS MATERIALIZED (
    SELECT CASE WHEN $4 THEN any_word ELSE every_word END AS words, any_word FROM q
  ), noted AS MATERIALIZED (
    SELECT reel.item_id AS id, (SELECT setweight(search_words(string_agg(note.text, E'\\n')), 'A') FROM (${typedWith("reel.item_id")}) note) AS typed
    FROM (
      SELECT DISTINCT home.item_id FROM messages m JOIN item_messages home ON home.mid = ${HOME}
      WHERE search_words(m.text) @@ (SELECT any_word FROM wanted)) reel
  ), hits AS (
    SELECT i.id, i.search AS words FROM items i
    WHERE i.search @@ (SELECT words FROM wanted) AND i.id NOT IN (SELECT id FROM noted)
    UNION ALL
    SELECT i.id, i.search || noted.typed FROM noted JOIN items i USING (id)
    WHERE i.search || noted.typed @@ (SELECT words FROM wanted)
  ), ranked AS (
    SELECT id, ts_rank(words, (SELECT words FROM wanted), 1)::float8 AS rank FROM hits
  ), page AS (
    SELECT i.id, ranked.rank FROM ranked JOIN items i USING (id)
    WHERE $5::float8 IS NULL OR ranked.rank < $5
       OR (ranked.rank = $5 AND (i.sent_at < $6::timestamptz OR (i.sent_at = $6::timestamptz AND i.id > $7::uuid)))
    ORDER BY ranked.rank DESC, i.sent_at DESC, i.id LIMIT $8
  )
  SELECT ${COLUMNS}, page.rank FROM page JOIN items i USING (id) ORDER BY page.rank DESC, i.sent_at DESC, i.id`;

export type SearchRequest = { query: string; anyWord: boolean; after?: SearchCursor | undefined; limit: number };

export async function searchItems(client: pg.PoolClient, { query, anyWord, after, limit }: SearchRequest): Promise<RankedRow[]> {
  const { rows } = await client.query<RankedRow>(
    SEARCH, [...searchForms(query), anyWord, after?.rank, after?.sentAt, after?.id, limit],
  );
  return rows;
}
