-- One row per agent turn that reported usage. `cum_*` hold the thread's cumulative totals for
-- runtimes that report running totals (Codex), so the next turn can be recorded as a delta.
CREATE TABLE agent_token_usage (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  thread_id TEXT,
  runtime TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cum_input_tokens INTEGER,
  cum_output_tokens INTEGER,
  cum_cache_read_tokens INTEGER,
  cum_cache_write_tokens INTEGER,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX agent_token_usage_session_idx ON agent_token_usage (session_id);
--> statement-breakpoint
CREATE INDEX agent_token_usage_created_idx ON agent_token_usage (created_at);
