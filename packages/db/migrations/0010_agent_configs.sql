CREATE TABLE agent_configs (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  runtime TEXT NOT NULL CHECK(runtime IN ('codex','claude')),
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO agent_configs (id, name, runtime, model, effort, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000001', 'Codex · default model', 'codex', '', '', '2026-10-26T00:00:00.000Z', '2026-10-26T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000002', 'Claude Code · default model', 'claude', '', '', '2026-10-26T00:00:00.000Z', '2026-10-26T00:00:00.000Z');
--> statement-breakpoint
CREATE TABLE project_agent_settings (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id),
  coordinator_config_id TEXT REFERENCES agent_configs(id),
  worker_config_ids TEXT NOT NULL DEFAULT '[]',
  default_worker_config_id TEXT REFERENCES agent_configs(id),
  permission TEXT NOT NULL DEFAULT 'ask' CHECK(permission IN ('ask','auto')),
  max_active_workers INTEGER NOT NULL DEFAULT 1 CHECK(max_active_workers BETWEEN 1 AND 8),
  max_tasks INTEGER NOT NULL DEFAULT 8 CHECK(max_tasks BETWEEN 1 AND 64),
  max_turns_per_task INTEGER NOT NULL DEFAULT 20 CHECK(max_turns_per_task BETWEEN 1 AND 200),
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN config_id TEXT REFERENCES agent_configs(id);
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN worktree_path TEXT;
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN branch TEXT;
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN base_revision TEXT;
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN worktree_status TEXT CHECK(worktree_status IS NULL OR worktree_status IN ('active','discarded'));
