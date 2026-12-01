-- Migration 0002 (append-only; AGENT.md invariant 11): adds the snapshot HTML mirror used by
-- /v1/extract (CSS selector extraction needs a DOM source; §11 v1 model had none — flagged as
-- an open decision in the PR) and the §11 authorization_tokens table for the POST flow.
ALTER TABLE snapshots ADD COLUMN html_mirror TEXT NOT NULL DEFAULT '';

CREATE TABLE authorization_tokens (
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
CREATE INDEX idx_auth_tokens_expires ON authorization_tokens(expires_at);
