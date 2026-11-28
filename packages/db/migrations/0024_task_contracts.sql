-- Parallel work: contract tasks others wait for, and the task a queued task waits on.
ALTER TABLE agent_tasks ADD COLUMN contract INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN blocked_by TEXT;
