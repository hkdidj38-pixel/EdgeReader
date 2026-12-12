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
import { ApiError } from "../core/errors";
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

/* ---------------- snapshot row validation (fail-closed) ---------------- */

/**
 * Bounds for a stored snapshot row. Every writer in this repo produces rows
 * inside these bounds by construction (config caps snapshot TTL at 3600s;
 * document processing caps markdown/content HTML; snapshotRowForInsert
 * slices content_html to MAX_CONTENT_HTML_BYTES code units). Records outside
 * them are corrupt or foreign and must never be hydrated or served.
 */
export const MAX_SNAPSHOT_ROW_CHARS = 4 * 1024 * 1024;
export const MAX_SNAPSHOT_TTL_MS = 3600 * 1000;
const MAX_MARKDOWN_CHARS = 1024 * 1024;
const MAX_JSON_FIELD_CHARS = 1024 * 1024;
const ISO_UTC_PREFIX = "0000-00-00T00:00:00";

export function assertSnapshotActionSize(row: SnapshotRow): void {
  if (row.actions_json.length > MAX_JSON_FIELD_CHARS) {
    throw new ApiError("RESOURCE_LIMIT_EXCEEDED", "Snapshot action map exceeds the storage limit.");
  }
}

function parseIsoUtcMs(value: string): number | null {
  if (value.length !== 20 && (value.length < 22 || value.length > 24)) return null;
  if (!value.endsWith("Z")) return null;
  for (let i = 0; i < value.length - 1; i++) {
    const expected = ISO_UTC_PREFIX[i] ?? (i === 19 ? "." : "0");
    if (expected === "0") {
      const digit = value.charCodeAt(i);
      if (digit < 48 || digit > 57) return null;
    } else if (value[i] !== expected) {
      return null;
    }
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function jsonParsesTo(raw: string, kind: "object" | "array"): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    if (kind === "array") return Array.isArray(value);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Strict structural validation for a stored/hydrated snapshot row.
 * Malformed expiry timestamps (which would otherwise compare as NaN and
 * never expire), unparseable JSON fields, oversized records, and impossible
 * fetched/expires windows all fail closed (return false).
 */
export function isValidSnapshotRow(value: unknown, expectedId?: string): value is SnapshotRow {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const fields = [
    "id",
    "owner_hash",
    "source_url",
    "fetched_at",
    "expires_at",
    "markdown",
    "metadata_json",
    "actions_json",
    "limitations_json",
    "content_html",
  ] as const;
  for (const field of fields) {
    if (typeof rec[field] !== "string") return false;
  }
  const row = rec as unknown as SnapshotRow;
  if (expectedId !== undefined && row.id !== expectedId) return false;
  if (row.id === "" || row.id.length > 128) return false;
  if (row.owner_hash === "" || row.owner_hash.length > 128 || /\s/.test(row.owner_hash))
    return false;
  if (row.truncated !== 0 && row.truncated !== 1) return false;
  const fetchedMs = parseIsoUtcMs(row.fetched_at);
  const expiresMs = parseIsoUtcMs(row.expires_at);
  if (fetchedMs === null || expiresMs === null) return false;
  if (expiresMs <= fetchedMs || expiresMs - fetchedMs > MAX_SNAPSHOT_TTL_MS) return false;
  let url: URL;
  try {
    url = new URL(row.source_url);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (row.markdown.length > MAX_MARKDOWN_CHARS) return false;
  if (row.content_html.length > MAX_CONTENT_HTML_BYTES) return false;
  if (row.metadata_json.length > MAX_JSON_FIELD_CHARS) return false;
  if (row.actions_json.length > MAX_JSON_FIELD_CHARS) return false;
  if (row.limitations_json.length > MAX_JSON_FIELD_CHARS) return false;
  if (!jsonParsesTo(row.metadata_json, "object")) return false;
  if (!jsonParsesTo(row.actions_json, "array")) return false;
  if (!jsonParsesTo(row.limitations_json, "array")) return false;
  const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  if (metadata.trust_level !== "untrusted") return false;
  if (metadata.source_url !== row.source_url) return false;
  if (JSON.stringify(row).length > MAX_SNAPSHOT_ROW_CHARS) return false;
  return true;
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
