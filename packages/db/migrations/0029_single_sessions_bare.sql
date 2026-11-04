-- Single-agent sessions no longer run library agents. Each keeps its model and effort, and reads
-- the project's live instructions instead of the prompt frozen when the agent was picked.
UPDATE agent_sessions
SET config_id = NULL,
  instructions_snapshot = NULL,
  agent_snapshot = CASE
    WHEN agent_snapshot IS NULL THEN NULL
    ELSE json_set(agent_snapshot, '$.configId', '', '$.name', '', '$.sha256', NULL, '$.role', NULL)
  END
WHERE role = 'single' AND config_id IS NOT NULL;
