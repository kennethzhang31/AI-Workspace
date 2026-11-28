-- Worker roles and routing text from agent files. A null role is unconfirmed and runs as an implementer.
ALTER TABLE agent_configs ADD COLUMN role TEXT CHECK(role IN ('explorer','implementer','reviewer'));
--> statement-breakpoint
ALTER TABLE agent_configs ADD COLUMN use_for TEXT NOT NULL DEFAULT '';
