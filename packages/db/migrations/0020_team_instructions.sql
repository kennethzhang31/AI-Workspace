-- Coordinator instructions belong to the team, not to whichever agent is its coordinator.
ALTER TABLE agent_teams ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE project_agent_settings ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE agent_teams SET instructions = COALESCE((SELECT note FROM agent_team_members m
  WHERE m.team_id = agent_teams.id AND m.role = 'coordinator'), '');
--> statement-breakpoint
UPDATE project_agent_settings SET instructions = COALESCE((SELECT note FROM project_agent_members m
  WHERE m.project_id = project_agent_settings.project_id AND m.role = 'coordinator'), '');
--> statement-breakpoint
UPDATE agent_team_members SET note = '' WHERE role = 'coordinator';
--> statement-breakpoint
UPDATE project_agent_members SET note = '' WHERE role = 'coordinator';
