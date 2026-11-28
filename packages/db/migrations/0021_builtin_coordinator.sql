-- The coordinator is built in: teams list only workers, and runtime and model are chosen per session.
DELETE FROM agent_team_members WHERE role = 'coordinator';
--> statement-breakpoint
DELETE FROM project_agent_members WHERE role = 'coordinator';
