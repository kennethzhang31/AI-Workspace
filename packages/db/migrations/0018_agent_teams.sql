-- Reusable teams: a named roster that any number of projects can share.
CREATE TABLE agent_teams (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  default_worker_config_id TEXT REFERENCES agent_configs(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE agent_team_members (
  team_id TEXT NOT NULL REFERENCES agent_teams(id),
  config_id TEXT NOT NULL REFERENCES agent_configs(id),
  role TEXT NOT NULL CHECK(role IN ('coordinator','worker')),
  note TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  PRIMARY KEY (team_id, config_id, role)
);
--> statement-breakpoint
-- A project with a team uses its roster; permission and caps stay on the project.
ALTER TABLE project_agent_settings ADD COLUMN team_id TEXT REFERENCES agent_teams(id);
