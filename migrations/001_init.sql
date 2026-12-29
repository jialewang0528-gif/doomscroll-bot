CREATE TABLE owner (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  sender_id text NOT NULL,
  paired_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  mid text PRIMARY KEY,
  text text NOT NULL,
  sent_at timestamptz NOT NULL
);
CREATE INDEX messages_sent_at ON messages (sent_at);

CREATE TABLE deleted_mids (
  mid text PRIMARY KEY,
  deleted_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mid text NOT NULL,
  attachment_index int NOT NULL,
  content_key text NOT NULL UNIQUE,
  kind text NOT NULL,
  source_url text,
  caption text,
  sent_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'ready', 'failed')),
  attempt int NOT NULL DEFAULT 1,
  partial boolean NOT NULL DEFAULT false,
  blob_path text,
  analysis jsonb,
  research jsonb,
  error_code text,
  search_text text NOT NULL DEFAULT '',
  search tsvector GENERATED ALWAYS AS (to_tsvector('english', search_text)) STORED,
  UNIQUE (mid, attachment_index),
  CHECK (status <> 'failed' OR error_code IS NOT NULL)
);
CREATE INDEX items_sent_at ON items (sent_at DESC, id);
CREATE INDEX items_search ON items USING gin (search);
CREATE INDEX items_open ON items (updated_at) WHERE status IN ('received', 'processing');

-- One row per reply we have decided to send. The primary key makes a second send impossible.
CREATE TABLE replies (
  reply_key text PRIMARY KEY,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  outcome text CHECK (outcome IN ('sent', 'rejected', 'unknown'))
);

CREATE TABLE settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
