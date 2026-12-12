/**
 * Responsibility: The ONLY module that reads or writes the snapshots table. D1 CRUD with
 * owner filtering on every read, lazy expiry, TTL from config, and bounded serialization.
 */

import { MAX_CONTENT_HTML_BYTES } from "../core/document";
import type { ActionRef, Limitation, PageMetadata, Snapshot } from "../types/index";

// Canonical serialization limit lives with the document core (./core/document);
// storage imports it as the single source of truth and re-exports it so
// existing storage importers are unchanged.
export { MAX_CONTENT_HTML_BYTES };

export interface SnapshotRow {
  id: string;
  owner_hash: string;
  source_url: string;
  fetched_at: string;
  expires_at: string;
  markdown: string;
  metadata_json: string;
  actions_json: string;
  limitations_json: string;
  truncated: number;
  content_html: string;
}

export interface InsertSnapshotInput {
  snapshot: Snapshot;
  contentHtml: string;
  ttlSeconds: number;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function rowToSnapshot(row: SnapshotRow): Snapshot {
  return {
    id: row.id,
    owner_hash: row.owner_hash,
    source_url: row.source_url,
    fetched_at: row.fetched_at,
    expires_at: row.expires_at,
    markdown: row.markdown,
    metadata: parseJson<PageMetadata>(row.metadata_json, {
      trust_level: "untrusted",
      source_url: row.source_url,
      encoding_used: "utf-8",
    }),
    actions: parseJson<ActionRef[]>(row.actions_json, []),
    limitations: parseJson<Limitation[]>(row.limitations_json, []),
    truncated: row.truncated === 1,
  };
}

export async function insertSnapshot(db: D1Database, input: InsertSnapshotInput): Promise<void> {
  const { snapshot, ttlSeconds } = input;
  const now = new Date();
  const expires = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const contentHtml = input.contentHtml.slice(0, MAX_CONTENT_HTML_BYTES);
  await db
    .prepare(
      `INSERT INTO snapshots
        (id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      snapshot.id,
      snapshot.owner_hash,
      snapshot.source_url,
      now.toISOString(),
      expires,
      snapshot.markdown,
      JSON.stringify(snapshot.metadata),
      JSON.stringify(snapshot.actions),
      JSON.stringify(snapshot.limitations),
      snapshot.truncated ? 1 : 0,
      contentHtml,
    )
    .run();
}

/** Fetch a snapshot row scoped to owner; lazily deletes and returns null if expired. */
export async function getSnapshotRow(
  db: D1Database,
  id: string,
  ownerHash: string,
): Promise<SnapshotRow | null> {
  const row = await db
    .prepare(
      "SELECT id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html FROM snapshots WHERE id=? AND owner_hash=?",
    )
    .bind(id, ownerHash)
    .first<SnapshotRow>();
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await db.prepare("DELETE FROM snapshots WHERE id=?").bind(id).run();
    return null;
  }
  return row;
}

export async function getSnapshot(
  db: D1Database,
  id: string,
  ownerHash: string,
): Promise<Snapshot | null> {
  const row = await getSnapshotRow(db, id, ownerHash);
  return row ? rowToSnapshot(row) : null;
}

/** Delete all expired snapshots; returns number of rows removed. */
export async function deleteExpired(db: D1Database): Promise<number> {
  const nowIso = new Date().toISOString();
  const res = await db.prepare("DELETE FROM snapshots WHERE expires_at <= ?").bind(nowIso).run();
  return res.meta?.changes ?? 0;
}
