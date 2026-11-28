-- Eval suite: person-curated cases frozen from the project's own tasks, runs that replay them in
-- clean repositories, and one row per trial. Eval sessions and tasks never write outcome rows.
-- The base of a task's first attempt; a conflict hand-back later moves the worker session's base.
ALTER TABLE agent_tasks ADD COLUMN base_revision TEXT;
--> statement-breakpoint
CREATE TABLE eval_cases (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  level TEXT NOT NULL DEFAULT 'task' CHECK(level IN ('task','session')),
  kind TEXT NOT NULL DEFAULT 'capability' CHECK(kind IN ('capability','regression')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','retired')),
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  -- No foreign keys: deleting the source session or task keeps the case.
  source_task_id TEXT,
  source_session_id TEXT,
  source_outcome TEXT,
  base_revision TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  base_subdir TEXT NOT NULL DEFAULT '',
  base_source TEXT NOT NULL DEFAULT 'first_attempt' CHECK(base_source IN ('first_attempt','worker_session')),
  prompt TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '[]',
  check_command TEXT,
  paths TEXT NOT NULL DEFAULT '[]',
  setup_command TEXT NOT NULL DEFAULT '',
  agent_snapshot TEXT,
  roster_snapshot TEXT,
  reference_revision TEXT,
  validated_at TEXT,
  validation TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX eval_cases_project ON eval_cases(project_id, created_at);
--> statement-breakpoint
CREATE TABLE eval_runs (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- The hidden coordinator session that owns the run's tasks; cleared when it is deleted.
  coordinator_session_id TEXT,
  role TEXT NOT NULL DEFAULT 'manual' CHECK(role IN ('baseline','candidate','manual')),
  proposal_id TEXT,
  subject TEXT,
  case_ids TEXT NOT NULL DEFAULT '[]',
  k INTEGER NOT NULL DEFAULT 3,
  budget TEXT NOT NULL DEFAULT '{}',
  estimate TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','stopped','over_budget','failed','interrupted')),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  wall_ms INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX eval_runs_project ON eval_runs(project_id, created_at);
--> statement-breakpoint
CREATE INDEX eval_runs_coordinator ON eval_runs(coordinator_session_id);
--> statement-breakpoint
CREATE TABLE eval_trials (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  session_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','error','skipped','tainted','stopped')),
  check_passed INTEGER,
  scope_ok INTEGER,
  criteria_met INTEGER,
  criteria_total INTEGER,
  reviewer TEXT CHECK(reviewer IS NULL OR reviewer IN ('passed','failed')),
  passed INTEGER,
  approvals_denied INTEGER NOT NULL DEFAULT 0,
  taint TEXT,
  diff TEXT NOT NULL DEFAULT '',
  check_output TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  wall_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  UNIQUE(run_id, case_id, n)
);
--> statement-breakpoint
CREATE INDEX eval_trials_session ON eval_trials(session_id);
--> statement-breakpoint
ALTER TABLE review_proposals ADD COLUMN gate_baseline_run_id TEXT;
--> statement-breakpoint
ALTER TABLE review_proposals ADD COLUMN gate_candidate_run_id TEXT;
--> statement-breakpoint
ALTER TABLE review_proposals ADD COLUMN gate_verdict TEXT CHECK(gate_verdict IS NULL OR gate_verdict IN ('better','same','worse','inconclusive'));
