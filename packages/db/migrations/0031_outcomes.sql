-- Outcome log: one row per task that reached a final state, one per coordinator session, and
-- rejected memory proposals kept instead of deleted. Nothing here is read by an agent yet.
-- The merge-time check result of the task's latest acceptance attempt; null before one ran.
ALTER TABLE agent_tasks ADD COLUMN check_result TEXT CHECK(check_result IS NULL OR check_result IN ('passed','failed','not_run','none'));
--> statement-breakpoint
CREATE TABLE agent_task_outcomes (
  task_id TEXT PRIMARY KEY NOT NULL,
  coordinator_session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  agent_id TEXT,
  agent_name TEXT,
  role TEXT,
  runtime TEXT,
  model TEXT,
  effort TEXT,
  -- The task's final status.
  status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
  -- accepted: reported and accepted. reported_failed: the worker reported it could not do it.
  -- unreported: the worker ended without reporting. revision_limit: sent back too often (an
  -- escalation). error: the worker or the engine failed it. cancelled: stopped by the person.
  outcome TEXT NOT NULL CHECK(outcome IN ('accepted','reported_failed','unreported','revision_limit','error','cancelled')),
  escalated INTEGER NOT NULL DEFAULT 0,
  revisions INTEGER NOT NULL DEFAULT 0,
  review_passed INTEGER,
  review_failed INTEGER,
  check_result TEXT CHECK(check_result IS NULL OR check_result IN ('passed','failed','not_run','none')),
  approvals_asked INTEGER NOT NULL DEFAULT 0,
  approvals_denied INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  wall_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX agent_task_outcomes_project ON agent_task_outcomes(project_id, created_at);
--> statement-breakpoint
CREATE INDEX agent_task_outcomes_session ON agent_task_outcomes(coordinator_session_id);
--> statement-breakpoint
CREATE TABLE agent_session_outcomes (
  coordinator_session_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  tasks_total INTEGER NOT NULL DEFAULT 0,
  tasks_accepted INTEGER NOT NULL DEFAULT 0,
  tasks_escalated INTEGER NOT NULL DEFAULT 0,
  tasks_cancelled INTEGER NOT NULL DEFAULT 0,
  final_review TEXT CHECK(final_review IS NULL OR final_review IN ('passed','failed')),
  stalled INTEGER NOT NULL DEFAULT 0,
  -- The integration branch's head when last recorded, and whether the project's HEAD has it.
  integration_head TEXT,
  merged INTEGER NOT NULL DEFAULT 0,
  merged_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX agent_session_outcomes_project ON agent_session_outcomes(project_id, updated_at);
--> statement-breakpoint
-- Memory proposals the person rejected are kept, so a rejection is a signal.
CREATE TEMP TABLE project_memories_copy AS SELECT * FROM project_memories ORDER BY rowid;
--> statement-breakpoint
DROP TABLE project_memories;
--> statement-breakpoint
CREATE TABLE project_memories (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
INSERT INTO project_memories (id, project_id, body, status, session_id, created_at, updated_at)
  SELECT id, project_id, body, status, session_id, created_at, updated_at FROM project_memories_copy ORDER BY rowid;
--> statement-breakpoint
DROP TABLE project_memories_copy;
