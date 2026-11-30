CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  owner_hash TEXT NOT NULL,
  source_url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  markdown TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  limitations_json TEXT NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_snapshots_owner_expires ON snapshots(owner_hash, expires_at);
CREATE INDEX idx_snapshots_expires ON snapshots(expires_at);