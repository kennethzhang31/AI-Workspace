-- Adds the `reported` task status, the worker's criterion results and a revision count.
-- Rebuilt under the same name to widen the status CHECK. Dropping the table counts deferred
-- violations for referencing messages; re-inserting the same IDs clears them before commit.
PRAGMA defer_foreign_keys = ON;
--> statement-breakpoint
CREATE TEMP TABLE agent_tasks_copy AS SELECT * FROM agent_tasks ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_tasks;
--> statement-breakpoint
CREATE TABLE agent_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  coordinator_session_id TEXT NOT NULL REFERENCES sessions(id),
  worker_session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
  config_id TEXT NOT NULL REFERENCES agent_configs(id),
  title TEXT NOT NULL,
  spec TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','awaiting','reported','completed','failed','cancelled','interrupted')),
  outcome TEXT CHECK(outcome IS NULL OR outcome IN ('succeeded','failed','unreported')),
  summary TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  turns INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reported_at TEXT,
  criteria TEXT NOT NULL DEFAULT '[]',
  check_command TEXT,
  paths TEXT NOT NULL DEFAULT '[]',
  criteria_results TEXT NOT NULL DEFAULT '[]',
  revisions INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO agent_tasks (id, coordinator_session_id, worker_session_id, config_id, title, spec, status, outcome, summary, files, turns, cancel_requested, created_at, updated_at, reported_at, criteria, check_command, paths)
  SELECT id, coordinator_session_id, worker_session_id, config_id, title, spec, status, outcome, summary, files, turns, cancel_requested, created_at, updated_at, reported_at, criteria, check_command, paths FROM agent_tasks_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE agent_tasks_copy;
--> statement-breakpoint
CREATE INDEX agent_tasks_coordinator ON agent_tasks(coordinator_session_id);
