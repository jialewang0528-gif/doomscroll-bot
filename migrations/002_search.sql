-- Postgres keeps "owner/claude-code" and "Next.js" as one word each, so "claude-code" and "nextjs" miss them.
-- This stores names split ("claude code") and squashed ("nextjs"), and Chinese and Japanese one character at a time.
-- src/mcp/queries.ts rewrites each query the same ways.
--
-- Postgres raises an error for an index over 1 MB, which would lose the reel being saved. The caps make that impossible.
CREATE FUNCTION search_words(source text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURN
  to_tsvector('pg_catalog.english', regexp_replace(
    regexp_replace(left(source, 70000), '[-._/@]+', ' ', 'g') || E'\n' ||
    regexp_replace(regexp_replace(left(source, 70000), '(?<=[[:alnum:]])[-._]+(?=[[:alnum:]])', '', 'g'), '[/@]+', ' ', 'g'),
    '([\u3040-\u30ff\u3400-\u9fff])', ' \1 ', 'g'));

-- Title and names count for more than a passing word.
ALTER TABLE items DROP COLUMN search;
ALTER TABLE items ADD COLUMN search tsvector NOT NULL GENERATED ALWAYS AS (
  setweight(search_words(
    left(coalesce(analysis->>'title', ''), 1000) || ' ' ||
    left(coalesce(jsonb_path_query_array(analysis, '$.mentions[*].name')::text, ''), 4000) || ' ' ||
    left(coalesce(jsonb_path_query_array(research, '$.findings[*].repos[*].fullName')::text, ''), 4000)), 'A') ||
  search_words(left(coalesce(caption, ''), 5000) || E'\n' || search_text)) STORED;
CREATE INDEX items_search ON items USING gin (search);
CREATE INDEX messages_search ON messages USING gin (search_words(text));
