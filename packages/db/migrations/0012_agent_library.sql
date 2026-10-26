-- Agent configs become the engine's index of agent files. Rebuilt under the same name to drop
-- the UNIQUE name (invalid files may repeat a name) and add file fields. Dropping the table counts
-- deferred violations for referencing rows; re-inserting the same IDs clears them before commit.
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
  runtime TEXT NOT NULL CHECK(runtime IN ('codex','claude')),
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  sha256 TEXT,
  -- `pending`: a row from before agent files, written to a file by the engine on startup.
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ok','invalid','missing')),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO agent_configs (id, name, runtime, model, effort, created_at, updated_at)
  SELECT id, name, runtime, model, effort, created_at, updated_at FROM agent_configs_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_configs_copy;
--> statement-breakpoint
-- A project's team: one coordinator and any number of workers, each with an optional note.
CREATE TABLE project_agent_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  config_id TEXT NOT NULL REFERENCES agent_configs(id),
  role TEXT NOT NULL CHECK(role IN ('coordinator','worker')),
  note TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  PRIMARY KEY (project_id, config_id, role)
);
--> statement-breakpoint
INSERT INTO project_agent_members (project_id, config_id, role, position)
  SELECT project_id, coordinator_config_id, 'coordinator', 0 FROM project_agent_settings
  WHERE coordinator_config_id IS NOT NULL;
--> statement-breakpoint
INSERT INTO project_agent_members (project_id, config_id, role, position)
  SELECT s.project_id, j.value, 'worker', j.key FROM project_agent_settings s, json_each(s.worker_config_ids) j;
--> statement-breakpoint
CREATE TABLE project_agent_settings_next (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id),
  default_worker_config_id TEXT REFERENCES agent_configs(id),
  permission TEXT NOT NULL DEFAULT 'ask' CHECK(permission IN ('ask','auto')),
  max_active_workers INTEGER NOT NULL DEFAULT 3 CHECK(max_active_workers BETWEEN 1 AND 8),
  max_tasks INTEGER NOT NULL DEFAULT 8 CHECK(max_tasks BETWEEN 1 AND 64),
  max_turns_per_task INTEGER NOT NULL DEFAULT 20 CHECK(max_turns_per_task BETWEEN 1 AND 200),
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO project_agent_settings_next
  SELECT project_id, default_worker_config_id, permission, max_active_workers, max_tasks, max_turns_per_task, updated_at
  FROM project_agent_settings ORDER BY rowid;
--> statement-breakpoint
DROP TABLE project_agent_settings;
--> statement-breakpoint
ALTER TABLE project_agent_settings_next RENAME TO project_agent_settings;
--> statement-breakpoint
-- What a session ran: agent identity, file hash and model choice, plus its assembled instructions.
ALTER TABLE agent_sessions ADD COLUMN agent_snapshot TEXT;
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN instructions_snapshot TEXT;
