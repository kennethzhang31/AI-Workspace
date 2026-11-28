-- Retries: the task row holds the current attempt, and earlier attempts are kept here.
ALTER TABLE agent_tasks ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE TABLE agent_task_attempts (
  task_id TEXT NOT NULL REFERENCES agent_tasks(id),
  attempt INTEGER NOT NULL,
  worker_session_id TEXT NOT NULL REFERENCES sessions(id),
  status TEXT NOT NULL,
  outcome TEXT,
  summary TEXT,
  files TEXT NOT NULL,
  criteria_results TEXT NOT NULL,
  turns INTEGER NOT NULL,
  revisions INTEGER NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (task_id, attempt)
);
