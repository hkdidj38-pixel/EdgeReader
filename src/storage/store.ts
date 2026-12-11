/**
 * Responsibility: Runtime-neutral snapshot/auth-token storage port. The Worker
 * (Cloudflare D1) and the Apify Node.js runtime (node:sqlite + Apify KV) each
 * provide one implementation of this interface; routes, pipeline, and MCP
 * depend only on this port, never on a concrete database binding.
 *
 * Semantics preserved from the D1 implementation: owner-scoped reads on every
 * lookup, lazy expiry on read (expired rows are deleted and read as absent),
 * immutable snapshot rows (insert-only; duplicate id fails), and single-use
 * authorization tokens consumed by one atomic conditional UPDATE whose
 * bindings (snapshot, action, origin, fields hash, principal, expiry, unused)
 * must all match.
 */

import { MAX_CONTENT_HTML_BYTES } from "../core/document";
import type { ActionRef, Limitation, PageMetadata, Snapshot } from "../types/index";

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

/** Structural minimum of the D1 binding used by the Worker implementation (no global type needed). */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<{ meta?: { changes?: number } | null }>;
  first<T>(): Promise<T | null>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface InsertSnapshotInput {
  snapshot: Snapshot;
  contentHtml: string;
  ttlSeconds: number;
}

export interface AuthorizationTokenRow {
  token_hash: string;
  snapshot_id: string;
  action_ref: string;
  target_origin: string;
  method: string;
  fields_hash: string;
  principal_hash: string;
  expires_at: string;
}

export interface ConsumeAuthorizationInput {
  tokenHash: string;
  snapshotId: string;
  actionRef: string;
  targetOrigin: string;
  fieldsHash: string;
  principalHash: string;
  nowIso: string;
}

export interface SnapshotStore {
  insertSnapshot(input: InsertSnapshotInput): Promise<void>;
  getSnapshotRow(id: string, ownerHash: string): Promise<SnapshotRow | null>;
  deleteExpired(): Promise<number>;
  insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void>;
  /** Atomically mark the token used iff every binding matches; true iff exactly one row changed. */
  consumeAuthorizationToken(input: ConsumeAuthorizationInput): Promise<boolean>;
}

/* Shared SQL (single source for the D1 and node:sqlite implementations). */
export const SNAPSHOT_COLUMNS =
  "id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html";
export const INSERT_SNAPSHOT_SQL = `INSERT INTO snapshots
  (${SNAPSHOT_COLUMNS})
 VALUES (?,?,?,?,?,?,?,?,?,?,?)`;
export const SELECT_SNAPSHOT_SQL = `SELECT ${SNAPSHOT_COLUMNS} FROM snapshots WHERE id=? AND owner_hash=?`;
export const DELETE_SNAPSHOT_SQL = "DELETE FROM snapshots WHERE id=?";
export const DELETE_EXPIRED_SNAPSHOTS_SQL = "DELETE FROM snapshots WHERE expires_at <= ?";
export const INSERT_AUTHORIZATION_TOKEN_SQL = `INSERT INTO authorization_tokens
  (token_hash, snapshot_id, action_ref, target_origin, method, fields_hash, principal_hash, expires_at, used)
 VALUES (?,?,?,?,?,?,?,?,0)`;
export const CONSUME_AUTHORIZATION_TOKEN_SQL = `UPDATE authorization_tokens
 SET used=1
 WHERE token_hash=?
   AND used=0
   AND expires_at > ?
   AND snapshot_id=?
   AND action_ref=?
   AND target_origin=?
   AND method='POST'
   AND fields_hash=?
   AND principal_hash=?`;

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

/** Serialize an insert input to a storage row (single source for both implementations). */
export function snapshotRowForInsert(input: InsertSnapshotInput, now: Date): SnapshotRow {
  const { snapshot, ttlSeconds } = input;
  const expires = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  return {
    id: snapshot.id,
    owner_hash: snapshot.owner_hash,
    source_url: snapshot.source_url,
    fetched_at: now.toISOString(),
    expires_at: expires,
    markdown: snapshot.markdown,
    metadata_json: JSON.stringify(snapshot.metadata),
    actions_json: JSON.stringify(snapshot.actions),
    limitations_json: JSON.stringify(snapshot.limitations),
    truncated: snapshot.truncated ? 1 : 0,
    content_html: input.contentHtml.slice(0, MAX_CONTENT_HTML_BYTES),
  };
}
