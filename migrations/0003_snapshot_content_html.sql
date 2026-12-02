-- 0003_snapshot_content_html.sql
-- Append-only migration (AGENT.md §2.11). CSS-selector extraction (§7 /v1/extract) needs
-- the sanitized main-content DOM, which the markdown projection alone cannot provide.
-- content_html is sanitized (scripts/styles/forms stripped by the readability pass) and
-- is only ever treated as untrusted data; it is never rendered or executed.
ALTER TABLE snapshots ADD COLUMN content_html TEXT NOT NULL DEFAULT '';