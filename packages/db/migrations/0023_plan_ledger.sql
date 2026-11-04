-- The coordinator's plan ledger, kept outside the model's context, and the stall check.
CREATE TABLE agent_plans (
  coordinator_session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
  tier TEXT NOT NULL CHECK(tier IN ('quick','standard','complex')),
  facts TEXT NOT NULL DEFAULT '',
  steps TEXT NOT NULL DEFAULT '[]',
  progress TEXT,
  stalled_wakes INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  -- Written by the engine for a single QUICK task, not by the coordinator.
  auto INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN max_stalls INTEGER NOT NULL DEFAULT 3 CHECK(max_stalls BETWEEN 1 AND 10);
