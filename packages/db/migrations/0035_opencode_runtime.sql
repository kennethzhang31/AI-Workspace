-- OpenCode joins Codex and Claude Code as a live session runtime. SQLite cannot alter a CHECK, so
-- the live-session tables that limit `runtime` are rebuilt under the same names. `runs` (managed text
-- tasks) is untouched. Dropping a table counts deferred violations for referencing rows;
-- re-inserting the same IDs clears them before commit.
PRAGMA defer_foreign_keys = ON;
--> statement-breakpoint
CREATE TEMP TABLE agent_configs_copy AS SELECT * FROM agent_configs ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_configs;
--> statement-breakpoint
CREATE TABLE agent_configs (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  runtime TEXT NOT NULL CHECK(runtime IN ('codex','claude','opencode')),
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  sha256 TEXT,
  -- `pending`: a row from before agent files, written to a file by the engine on startup.
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ok','invalid','missing')),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  role TEXT CHECK(role IN ('explorer','implementer','reviewer')),
  use_for TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
INSERT INTO agent_configs (id, name, description, runtime, model, effort, prompt, sha256, status, error, created_at, updated_at, role, use_for)
  SELECT id, name, description, runtime, model, effort, prompt, sha256, status, error, created_at, updated_at, role, use_for
  FROM agent_configs_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_configs_copy;
--> statement-breakpoint
CREATE TEMP TABLE agent_sessions_copy AS SELECT * FROM agent_sessions ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_sessions;
--> statement-breakpoint
CREATE TABLE agent_sessions (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
  runtime TEXT CHECK(runtime IS NULL OR runtime IN ('codex','claude','opencode')),
  permission TEXT NOT NULL DEFAULT 'ask' CHECK(permission IN ('ask','auto')),
  thread_id TEXT,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle','running','awaiting')),
  active_turn_id TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  config_id TEXT REFERENCES agent_configs(id),
  worktree_path TEXT,
  branch TEXT,
  base_revision TEXT,
  worktree_status TEXT CHECK(worktree_status IS NULL OR worktree_status IN ('active','discarded')),
  role TEXT NOT NULL DEFAULT 'single' CHECK(role IN ('single','coordinator','worker')),
  orchestration TEXT,
  agent_snapshot TEXT,
  instructions_snapshot TEXT,
  host TEXT NOT NULL DEFAULT 'engine' CHECK(host IN ('engine','runner'))
);
--> statement-breakpoint
INSERT INTO agent_sessions (session_id, runtime, permission, thread_id, model, status, active_turn_id, last_error, updated_at, config_id, worktree_path, branch, base_revision, worktree_status, role, orchestration, agent_snapshot, instructions_snapshot, host)
  SELECT session_id, runtime, permission, thread_id, model, status, active_turn_id, last_error, updated_at, config_id, worktree_path, branch, base_revision, worktree_status, role, orchestration, agent_snapshot, instructions_snapshot, host
  FROM agent_sessions_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_sessions_copy;
--> statement-breakpoint
CREATE TEMP TABLE project_agent_settings_copy AS SELECT * FROM project_agent_settings ORDER BY rowid;
--> statement-breakpoint
DROP TABLE project_agent_settings;
--> statement-breakpoint
CREATE TABLE project_agent_settings (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id),
  default_worker_config_id TEXT REFERENCES agent_configs(id),
  permission TEXT NOT NULL DEFAULT 'ask' CHECK(permission IN ('ask','auto')),
  max_active_workers INTEGER NOT NULL DEFAULT 3 CHECK(max_active_workers BETWEEN 1 AND 8),
  max_tasks INTEGER NOT NULL DEFAULT 8 CHECK(max_tasks BETWEEN 1 AND 64),
  max_turns_per_task INTEGER NOT NULL DEFAULT 20 CHECK(max_turns_per_task BETWEEN 1 AND 200),
  updated_at TEXT NOT NULL,
  team_id TEXT REFERENCES agent_teams(id),
  instructions TEXT NOT NULL DEFAULT '',
  max_revisions INTEGER NOT NULL DEFAULT 3 CHECK(max_revisions BETWEEN 1 AND 10),
  max_stalls INTEGER NOT NULL DEFAULT 3 CHECK(max_stalls BETWEEN 1 AND 10),
  setup_command TEXT NOT NULL DEFAULT '',
  review_schedule TEXT NOT NULL DEFAULT 'off' CHECK(review_schedule IN ('off','nightly')),
  review_runtime TEXT CHECK(review_runtime IS NULL OR review_runtime IN ('claude','codex','opencode')),
  review_model TEXT NOT NULL DEFAULT '',
  review_effort TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
INSERT INTO project_agent_settings (project_id, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, updated_at, team_id, instructions, max_revisions, max_stalls, setup_command, review_schedule, review_runtime, review_model, review_effort)
  SELECT project_id, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, updated_at, team_id, instructions, max_revisions, max_stalls, setup_command, review_schedule, review_runtime, review_model, review_effort
  FROM project_agent_settings_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE project_agent_settings_copy;
