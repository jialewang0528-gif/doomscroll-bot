-- Every message that carried an item. The item goes only when the last of them is unsent, and a message that is
-- already here is a redelivery. items.mid, attachment_index and sent_at follow the newest one that is left.
--
-- Creating the table locks items against writes until this commits, so no row can slip past the copy below.
CREATE TABLE item_messages (
  mid text NOT NULL,
  attachment_index int NOT NULL,
  item_id uuid NOT NULL REFERENCES items ON DELETE CASCADE,
  sent_at timestamptz NOT NULL,
  PRIMARY KEY (mid, attachment_index)
);
CREATE INDEX item_messages_item ON item_messages (item_id);
CREATE INDEX item_messages_sent_at ON item_messages (sent_at, mid, attachment_index) INCLUDE (item_id);

-- An item always has its own message here, even when it is saved by code from before this table existed.
CREATE FUNCTION record_item_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO item_messages (mid, attachment_index, item_id, sent_at)
  VALUES (NEW.mid, NEW.attachment_index, NEW.id, NEW.sent_at) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER items_record_message AFTER INSERT OR UPDATE OF mid, attachment_index ON items
  FOR EACH ROW EXECUTE FUNCTION record_item_message();

INSERT INTO item_messages (mid, attachment_index, item_id, sent_at)
SELECT mid, attachment_index, id, sent_at FROM items;
