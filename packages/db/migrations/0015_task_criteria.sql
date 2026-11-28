-- Acceptance criteria and an optional check command for each delegated task.
ALTER TABLE agent_tasks ADD COLUMN criteria TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN check_command TEXT;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN paths TEXT NOT NULL DEFAULT '[]';
