CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, created_at TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE runs (
 id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), project_id TEXT NOT NULL REFERENCES projects(id),
 runtime TEXT NOT NULL CONSTRAINT run_runtime CHECK(runtime IN ('claude','codex')), status TEXT NOT NULL CONSTRAINT run_status CHECK(status IN ('created','running','cancelPending','cancelled','completed','failed','runtimeUnavailable')),
 incarnation_id TEXT, config_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_active_run_per_project ON runs(project_id) WHERE status IN ('created','running','cancelPending');
--> statement-breakpoint
CREATE TABLE incarnations (id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), last_sequence INTEGER NOT NULL DEFAULT 0);
--> statement-breakpoint
CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), incarnation_id TEXT NOT NULL REFERENCES incarnations(id),
  request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, operation TEXT NOT NULL, expires_at TEXT NOT NULL,
  status TEXT NOT NULL CONSTRAINT approval_status CHECK(status IN ('pending','approved','denied','invalidated')), created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX approval_request_identity ON approvals(run_id, incarnation_id, request_id);
--> statement-breakpoint
CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, run_id TEXT REFERENCES runs(id), created_at TEXT NOT NULL, data TEXT NOT NULL);
