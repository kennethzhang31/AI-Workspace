-- Engine-owned memory: approved project notes for coordinators, and each session's summary.
CREATE TABLE project_memories (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  -- Proposed by a coordinator and waiting for the person, or approved.
  status TEXT NOT NULL CHECK(status IN ('pending','approved')),
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE agent_summaries (
  coordinator_session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
