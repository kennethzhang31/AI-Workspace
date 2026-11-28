CREATE TABLE agent_sessions (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
  runtime TEXT CHECK(runtime IS NULL OR runtime IN ('codex','claude')),
  permission TEXT NOT NULL DEFAULT 'ask' CHECK(permission IN ('ask','auto')),
  thread_id TEXT,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle','running','awaiting')),
  active_turn_id TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE agent_items (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  native_key TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('user','assistant','reasoning','command','fileChange','tool','approval','notice')),
  status TEXT NOT NULL CHECK(status IN ('running','complete','failed','declined','interrupted','pending','approved','denied','expired')),
  text TEXT NOT NULL,
  detail TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(session_id, sequence)
);
--> statement-breakpoint
CREATE INDEX agent_items_status ON agent_items(session_id, kind, status);
