-- Read-only tool calls made while answering, as JSON. Never replayed into later turns.
ALTER TABLE chat_messages ADD COLUMN tools TEXT NOT NULL DEFAULT '[]';
