-- Reviewer tasks: a review names the task it checks, and a task its latest review. Plain IDs of
-- the same coordinator's tasks, kept by the engine.
ALTER TABLE agent_tasks ADD COLUMN review_of TEXT;
--> statement-breakpoint
ALTER TABLE agent_tasks ADD COLUMN review_task_id TEXT;
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN max_revisions INTEGER NOT NULL DEFAULT 3 CHECK(max_revisions BETWEEN 1 AND 10);
