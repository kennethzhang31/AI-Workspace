CREATE TABLE chat_conversations (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT REFERENCES projects(id),
  title TEXT NOT NULL,
  model_id TEXT NOT NULL,
  active_response_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  status TEXT NOT NULL CHECK(status IN ('complete','streaming','interrupted','failed')) CHECK(status != 'streaming' OR role = 'assistant'),
  content TEXT NOT NULL,
  model_id TEXT NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(conversation_id, sequence)
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_streaming_chat_response ON chat_messages(conversation_id) WHERE status='streaming';
