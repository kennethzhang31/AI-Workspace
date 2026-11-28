CREATE TABLE managed_runs (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
  incarnation_id TEXT NOT NULL,
  unit_name TEXT NOT NULL,
  prompt TEXT NOT NULL CONSTRAINT managed_prompt_bound CHECK(length(prompt) BETWEEN 1 AND 8000),
  instructions TEXT NOT NULL CONSTRAINT managed_instructions_bound CHECK(length(instructions) <= 8000),
  profile TEXT NOT NULL,
  invocation_id TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX managed_incarnation_identity ON managed_runs(incarnation_id);
--> statement-breakpoint
CREATE UNIQUE INDEX managed_unit_identity ON managed_runs(unit_name);
