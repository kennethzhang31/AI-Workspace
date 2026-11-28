-- Live runner units can host OpenCode sessions, so `runs` (which records each unit's runtime)
-- accepts 'opencode'. SQLite cannot alter a CHECK, so the table is rebuilt under the same name.
-- Dropping a table counts deferred violations for the rows that reference it; re-inserting the
-- same IDs clears them before commit.
PRAGMA defer_foreign_keys = ON;
--> statement-breakpoint
CREATE TEMP TABLE runs_copy AS SELECT * FROM runs ORDER BY rowid;
--> statement-breakpoint
DROP TABLE runs;
--> statement-breakpoint
CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  runtime TEXT NOT NULL CONSTRAINT run_runtime CHECK(runtime IN ('claude','codex','opencode')),
  status TEXT NOT NULL CONSTRAINT run_status CHECK(status IN ('created','running','cancelPending','cancelled','completed','failed','runtimeUnavailable')),
  incarnation_id TEXT,
  config_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'managed' CHECK(kind IN ('managed','live')),
  -- Managed text tasks stay on Claude and Codex; only a live runner unit can host OpenCode.
  CONSTRAINT run_managed_runtime CHECK(kind = 'live' OR runtime IN ('claude','codex'))
);
--> statement-breakpoint
INSERT INTO runs (id, session_id, project_id, runtime, status, incarnation_id, config_version, created_at, kind)
  SELECT id, session_id, project_id, runtime, status, incarnation_id, config_version, created_at, kind
  FROM runs_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE runs_copy;
--> statement-breakpoint
CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id)
  WHERE status IN ('created','running','cancelPending') AND kind='managed';
