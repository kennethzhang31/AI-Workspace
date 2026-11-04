-- Model reasoning shown beside the answer. Never sent back to the provider as history.
ALTER TABLE chat_messages ADD COLUMN thinking TEXT NOT NULL DEFAULT '';
