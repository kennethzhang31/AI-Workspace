CREATE TABLE runner_credentials (
 token_hash TEXT PRIMARY KEY NOT NULL,
 run_id TEXT NOT NULL REFERENCES runs(id),
 incarnation_id TEXT NOT NULL REFERENCES incarnations(id),
 expires_at TEXT NOT NULL,
 revoked_at TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX runner_credential_scope ON runner_credentials(run_id, incarnation_id);
