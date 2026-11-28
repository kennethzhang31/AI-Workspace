-- A command the person chooses to run in each new implementer worktree, such as an offline install.
-- Empty by default: nothing is detected or run unless the person sets it.
ALTER TABLE project_agent_settings ADD COLUMN setup_command TEXT NOT NULL DEFAULT '';
