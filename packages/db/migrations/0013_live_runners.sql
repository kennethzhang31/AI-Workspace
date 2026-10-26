-- Live session agents hosted in runner units. Each unit lifetime is one `live` run with one
-- incarnation, reusing runner credentials, sequenced receipts and exact one-shot approvals.
ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'managed' CHECK(kind IN ('managed','live'));
--> statement-breakpoint
-- Live runs do not take the project's single managed-run slot.
DROP INDEX one_active_run_per_project;
--> statement-breakpoint
CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id)
  WHERE status IN ('created','running','cancelPending') AND kind='managed';
--> statement-breakpoint
CREATE TABLE live_runs (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  incarnation_id TEXT NOT NULL UNIQUE,
  unit_name TEXT NOT NULL UNIQUE,
  cwd TEXT NOT NULL,
  invocation_id TEXT,
  -- Highest command ID the runner has asked past, so it has received everything up to it.
  command_cursor INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX live_runs_session ON live_runs(session_id);
--> statement-breakpoint
-- Engine-to-runner commands (turn, stop, shutdown), kept until the run ends.
CREATE TABLE live_commands (
  run_id TEXT NOT NULL REFERENCES runs(id),
  id INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, id)
);
--> statement-breakpoint
-- Workspace tool calls from a runner, keyed by the runtime's call ID so a retry acts once.
CREATE TABLE live_tool_calls (
  run_id TEXT NOT NULL REFERENCES runs(id),
  call_id TEXT NOT NULL,
  name TEXT NOT NULL,
  arguments_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('started','done')),
  resume TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, call_id)
);
--> statement-breakpoint
ALTER TABLE agent_sessions ADD COLUMN host TEXT NOT NULL DEFAULT 'engine' CHECK(host IN ('engine','runner'));
--> statement-breakpoint
-- A runner-hosted approval item points at its exact, durable approval.
ALTER TABLE agent_items ADD COLUMN approval_id TEXT;
