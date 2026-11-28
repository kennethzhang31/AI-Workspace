-- No REFERENCES: SQLite cannot drop a foreign-key column, and the engine keeps it consistent.
ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'single' CHECK(role IN ('single','coordinator','worker'));
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN orchestration TEXT;
--> statement-breakpoint
CREATE TABLE agent_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  coordinator_session_id TEXT NOT NULL REFERENCES sessions(id),
  worker_session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
  config_id TEXT NOT NULL REFERENCES agent_configs(id),
  title TEXT NOT NULL,
  spec TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','awaiting','completed','failed','cancelled','interrupted')),
  outcome TEXT CHECK(outcome IS NULL OR outcome IN ('succeeded','failed','unreported')),
  summary TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  turns INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reported_at TEXT
);
--> statement-breakpoint
CREATE INDEX agent_tasks_coordinator ON agent_tasks(coordinator_session_id);
--> statement-breakpoint
CREATE TABLE agent_messages (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id),
  direction TEXT NOT NULL CHECK(direction IN ('up','down')),
  kind TEXT NOT NULL CHECK(kind IN ('status','question','finding','instruction','answer')),
  origin TEXT NOT NULL CHECK(origin IN ('worker','coordinator','engine')),
  body TEXT NOT NULL,
  in_reply_to TEXT REFERENCES agent_messages(id),
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
--> statement-breakpoint
CREATE INDEX agent_messages_task ON agent_messages(task_id, direction, delivered_at);
