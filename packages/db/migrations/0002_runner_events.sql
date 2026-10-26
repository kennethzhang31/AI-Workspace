CREATE TABLE runner_events (incarnation_id TEXT NOT NULL REFERENCES incarnations(id), sequence INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(incarnation_id, sequence));
