-- One round is one answer to him. `attempt` goes up for every new run, also when a dead one is restarted.
-- `round` goes up only when he sends the reel again and it is worth reading again. So a reply belongs to a round,
-- and no crash or restart in between can make him hear the same thing twice.
ALTER TABLE items ADD COLUMN round int NOT NULL DEFAULT 1;

-- This copy came when the item had been read already, so it is answered with "Already saved". It is kept because Meta
-- delivers a message again when we crash before answering, and by then the copy is no longer new.
ALTER TABLE item_messages ADD COLUMN already_saved boolean NOT NULL DEFAULT false;
