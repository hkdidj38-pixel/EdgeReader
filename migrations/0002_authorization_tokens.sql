-- 0002_authorization_tokens.sql
-- Append-only migration (AGENT.md §2.11): adds the single-use POST authorization
-- token store referenced by §8.5 and §11. Never edit a shipped migration.
CREATE TABLE IF NOT EXISTS authorization_tokens (
  token_hash TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL,
  action_ref TEXT NOT NULL,
  target_origin TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'POST',
  fields_hash TEXT NOT NULL,
  principal_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (snapshot_id) REFERENCES snapshots(id)
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires ON authorization_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_snapshot ON authorization_tokens(snapshot_id, action_ref);