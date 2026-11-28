-- Review passes: an agent reads the outcome log and recent sessions and proposes changes to memory,
-- the playbook and agent files. Everything it proposes waits for the person.
CREATE TABLE review_passes (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- The review agent's own session; cleared when that session is deleted.
  session_id TEXT,
  runtime TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('running','done','failed','cancelled')),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual','scheduled')),
  -- When the previous finished pass started: outcome rows written after it are this pass's input.
  since TEXT,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
--> statement-breakpoint
CREATE INDEX review_passes_project ON review_passes(project_id, started_at);
--> statement-breakpoint
CREATE UNIQUE INDEX one_running_review_pass ON review_passes(project_id) WHERE status='running';
--> statement-breakpoint
ALTER TABLE project_memories ADD COLUMN review_pass_id TEXT;
--> statement-breakpoint
ALTER TABLE project_memories ADD COLUMN review_evidence TEXT;
--> statement-breakpoint
CREATE TABLE review_proposals (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  review_pass_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('memory_revise','memory_retire','playbook','agent')),
  -- A memory note's id, 'team:<id>' or 'project:<id>' for a playbook, or an agent's id.
  target_id TEXT NOT NULL,
  old_text TEXT NOT NULL,
  new_text TEXT,
  reason TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','stale')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
--> statement-breakpoint
CREATE INDEX review_proposals_project ON review_proposals(project_id, created_at);
--> statement-breakpoint
CREATE INDEX review_proposals_pass ON review_proposals(review_pass_id);
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN review_schedule TEXT NOT NULL DEFAULT 'off' CHECK(review_schedule IN ('off','nightly'));
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN review_runtime TEXT CHECK(review_runtime IS NULL OR review_runtime IN ('claude','codex'));
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN review_model TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN review_effort TEXT NOT NULL DEFAULT '';
