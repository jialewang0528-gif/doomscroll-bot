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
// blob_path, mid and the other internal columns are never selected, so they cannot leak.
const COLUMNS = `i.id, i.kind, i.status, i.partial, i.error_code, i.caption, i.source_url, i.analysis, i.research, ${utc("i.sent_at")} AS "sentAt"`;
const TYPED_NEAR = "m.sent_at BETWEEN i.sent_at - interval '2 minutes' AND i.sent_at + interval '2 minutes'";

/** Every tool runs inside this, so Postgres itself refuses a write. */
export const READ_ONLY = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '8s'";

export async function listItems(client: pg.PoolClient, filter: ListFilter): Promise<ItemRow[]> {
  const { rows } = await client.query<ItemRow>(
    `SELECT ${COLUMNS} FROM items i
     WHERE ($1::text IS NULL OR i.status = $1)
       AND ($2::timestamptz IS NULL OR i.sent_at >= $2)
       AND ($3::timestamptz IS NULL OR i.sent_at < $3)
       AND ($4::timestamptz IS NULL OR i.sent_at < $4 OR (i.sent_at = $4 AND i.id > $5::uuid))
     ORDER BY i.sent_at DESC, i.id LIMIT $6`,
    [filter.status, filter.sentAfter, filter.sentBefore, filter.after?.sentAt, filter.after?.id, filter.limit],
  );
  return rows;
}

export async function getItem(client: pg.PoolClient, id: string): Promise<ItemRow | undefined> {
  return (await client.query<ItemRow>(`SELECT ${COLUMNS} FROM items i WHERE i.id = $1`, [id])).rows[0];
}

export async function typedNear(client: pg.PoolClient, id: string): Promise<TypedMessage[]> {
  const { rows } = await client.query<TypedMessage>(
    `SELECT m.text, ${utc("m.sent_at")} AS "sentAt" FROM items i JOIN messages m ON ${TYPED_NEAR}
     WHERE i.id = $1 ORDER BY m.sent_at, m.mid LIMIT 20`,
    [id],
  );
  return rows;
}

const COMPOUND = /[\p{L}\p{N}]+(?:[-._/@]+[\p{L}\p{N}]+)+/gu;
const spaced = (text: string) => text.replace(/[-._/@]+/g, " ");
const squashed = (text: string) => text.replace(/(?<=[\p{L}\p{N}])[-._]+(?=[\p{L}\p{N}])/gu, "").replace(/[/@]+/g, " ");

/**
 * Postgres keeps "owner/claude-code" and "Next.js" as one word each, so "claude-code" and "nextjs" miss them.
 * The query is tried three ways: compounds as phrases, compounds squashed, and a short query as one word.
 */
export function searchForms(query: string): [string, string, string] {
  const rewrite = (form: (text: string) => string) =>
    query.split('"').map((part, i) => (i % 2 === 1 ? form(part) : part.replace(COMPOUND, (name) => `"${form(name)}"`))).join('"');
  const usesOperators = /"|(?:^|\s)-|(?:^|\s)or(?:\s|$)/i.test(query);
  const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [rewrite(spaced), rewrite(squashed), !usesOperators && words.length <= 3 ? words.join("") : ""];
}

// The same two rewrites on the stored side.
const vector = (text: string) => `to_tsvector('english',
  regexp_replace(${text}, '[-._/@]+', ' ', 'g') || E'\\n' ||
  regexp_replace(regexp_replace(${text}, '(?<=[[:alnum:]])[-._]+(?=[[:alnum:]])', '', 'g'), '[/@]+', ' ', 'g'))`;

const SEARCH = `
  WITH q AS (
    SELECT websearch_to_tsquery('english', $1) || websearch_to_tsquery('english', $2) || websearch_to_tsquery('english', $3) AS terms
  ), docs AS MATERIALIZED (
    SELECT i.id, setweight(${vector("names.text")}, 'A') || ${vector("body.text")} AS words,
           lower(names.text || E'\\n' || body.text) AS plain
    FROM items i
    CROSS JOIN LATERAL (SELECT concat_ws(E'\\n', i.analysis->>'title',
      (SELECT string_agg(v #>> '{}', E'\\n') FROM (
        SELECT jsonb_path_query(i.analysis, '$.mentions[*].name') UNION ALL
        SELECT jsonb_path_query(i.analysis, '$.mentions[*].urlSeen') UNION ALL
        SELECT jsonb_path_query(i.research, '$.findings[*].repos[*].fullName')) names(v)),
      (SELECT string_agg(m.text, E'\\n') FROM messages m WHERE ${TYPED_NEAR})) AS text) names
    CROSS JOIN LATERAL (SELECT concat_ws(E'\\n', i.search_text, i.caption) AS text) body
  ), hits AS (
    SELECT docs.id, ts_rank(docs.words, q.terms, 1)::float8 AS rank FROM docs, q
    WHERE docs.words @@ q.terms OR ($4::text IS NOT NULL AND strpos(docs.plain, lower($4)) > 0)
  )
  SELECT ${COLUMNS}, hits.rank FROM hits JOIN items i USING (id)
  WHERE $5::float8 IS NULL OR hits.rank < $5
     OR (hits.rank = $5 AND (i.sent_at < $6::timestamptz OR (i.sent_at = $6::timestamptz AND i.id > $7::uuid)))
  ORDER BY hits.rank DESC, i.sent_at DESC, i.id LIMIT $8`;

export async function searchItems(
  client: pg.PoolClient, query: string, after: SearchCursor | undefined, limit: number,
): Promise<RankedRow[]> {
  // The English parser does not split Chinese or Japanese into words, so those also match as plain text.
  const literal = /[^\x00-\x7f]/.test(query) ? query.trim() : null;
  const { rows } = await client.query<RankedRow>(
    SEARCH, [...searchForms(query), literal, after?.rank, after?.sentAt, after?.id, limit],
  );
  return rows;
}
