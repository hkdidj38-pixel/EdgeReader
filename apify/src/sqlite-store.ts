/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Node.js 24 `node:sqlite` (DatabaseSync) implementation of
 * the shared SnapshotStore port for the Apify runtime. Single-writer,
 * serialized synchronous access (one process, one connection) with bounded,
 * pre-prepared parameterized statements — no ORM, no extra dependency.
 *
 * SCHEMA EQUIVALENCE: `SQLITE_MIGRATIONS` below reproduces migrations/
 * 0001_initial.sql, 0002_authorization_tokens.sql, and
 * 0003_snapshot_content_html.sql statement-for-statement (append-only order).
 * A test applies the on-disk migration files to a scratch database and this
 * embedded schema to another, then compares sqlite_master SQL per object.
 * Applied migrations are recorded in `schema_migrations` so reopening an
 * existing database file is idempotent and future append-only migrations
 * apply in order inside a transaction.
 *
 * SCOPE: this file is bounded LOCAL transactional state only. It is not
 * shared-file synchronized between Actor runs/instances (unsafe), and
 * snapshots are not guaranteed to survive container replacement. There is
 * no Key-Value-Store mirroring in the supported runtime: reopening the
 * same local file in the same container preserves snapshots, while
 * `openForServer` still invalidates outstanding POST tokens at startup.
 */

import { DatabaseSync } from "node:sqlite";
import type {
  AuthorizationTokenRow,
  ConsumeAuthorizationInput,
  InsertSnapshotInput,
  SnapshotRow,
  SnapshotStore,
} from "../../src/storage/store";
import {
  assertSnapshotActionSize,
  CONSUME_AUTHORIZATION_TOKEN_SQL,
  DELETE_EXPIRED_SNAPSHOTS_SQL,
  DELETE_SNAPSHOT_SQL,
  INSERT_AUTHORIZATION_TOKEN_SQL,
  INSERT_SNAPSHOT_SQL,
  isValidSnapshotRow,
  SELECT_SNAPSHOT_SQL,
  snapshotRowForInsert,
} from "../../src/storage/store";

export const SQLITE_MIGRATIONS: ReadonlyArray<{ name: string; sql: string }> = [
  {
    name: "0001_initial",
    sql: `CREATE TABLE snapshots (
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
CREATE INDEX idx_snapshots_expires ON snapshots(expires_at);`,
  },
  {
    name: "0002_authorization_tokens",
    sql: `CREATE TABLE IF NOT EXISTS authorization_tokens (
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
CREATE INDEX IF NOT EXISTS idx_auth_tokens_snapshot ON authorization_tokens(snapshot_id, action_ref);`,
  },
  {
    name: "0003_snapshot_content_html",
    sql: `ALTER TABLE snapshots ADD COLUMN content_html TEXT NOT NULL DEFAULT '';`,
  },
];

export class SqliteSnapshotStore implements SnapshotStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
    this.applyMigrations();
  }

  /** Open (creating if needed) the database at `path` (`:memory:` for tests). */
  static open(path: string): SqliteSnapshotStore {
    return new SqliteSnapshotStore(new DatabaseSync(path));
  }

  /** Open a server store and invalidate authorizations from an earlier process. */
  static openForServer(path: string): SqliteSnapshotStore {
    const store = SqliteSnapshotStore.open(path);
    try {
      store.invalidateAuthorizationTokens();
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  /** Invalidate outstanding POST authorizations before serving requests. */
  invalidateAuthorizationTokens(): void {
    this.db.exec("DELETE FROM authorization_tokens");
  }

  private closed = false;

  /** Idempotent: shutdown paths may race; closing twice is not an error. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private applyMigrations(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')));",
    );
    const applied = this.db
      .prepare("SELECT name FROM schema_migrations")
      .all()
      .map((r) => String((r as { name: unknown }).name));
    const record = this.db.prepare("INSERT INTO schema_migrations (name) VALUES (?)");
    for (const migration of SQLITE_MIGRATIONS) {
      if (applied.includes(migration.name)) continue;
      this.db.exec("BEGIN");
      try {
        this.db.exec(migration.sql);
        record.run(migration.name);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  /**
   * Insert a fully-formed row. Throws on duplicate id and on any row
   * failing strict validation — invalid rows never enter local storage
   * (fail closed; this is the single validation boundary for inserts).
   */
  insertSnapshotRow(row: SnapshotRow): SnapshotRow {
    if (!isValidSnapshotRow(row, row.id)) {
      throw new Error("invalid snapshot row refused");
    }
    this.db.prepare(INSERT_SNAPSHOT_SQL).run(
        row.id,
        row.owner_hash,
        row.source_url,
        row.fetched_at,
        row.expires_at,
        row.markdown,
        row.metadata_json,
        row.actions_json,
        row.limitations_json,
        row.truncated,
        row.content_html,
      );
    return row;
  }

  async insertSnapshot(input: InsertSnapshotInput): Promise<void> {
    const row = snapshotRowForInsert(input, new Date());
    assertSnapshotActionSize(row);
    this.insertSnapshotRow(row);
  }

  /** Delete one snapshot row by id (compensating rollback for durable writes). */
  deleteSnapshotRow(id: string): void {
    this.db.prepare(DELETE_SNAPSHOT_SQL).run(id);
  }

  async getSnapshotRow(id: string, ownerHash: string): Promise<SnapshotRow | null> {
    const row = this.db
      .prepare(SELECT_SNAPSHOT_SQL)
      .get(id, ownerHash) as SnapshotRow | undefined;
    if (!row) return null;
    const expiresMs = Date.parse(row.expires_at);
    // Unparseable expiry (NaN) must fail closed, never read as "never expires".
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      this.db.prepare("DELETE FROM authorization_tokens WHERE snapshot_id=?").run(id);
      this.deleteSnapshotRow(id);
      return null;
    }
    return row;
  }

  /** Ids of expired snapshots (used by tests/diagnostics; purge is deleteExpired). */
  listExpiredSnapshotIds(nowIso: string): string[] {
    return this.db
      .prepare("SELECT id FROM snapshots WHERE expires_at <= ?")
      .all(nowIso)
      .map((r) => String((r as { id: unknown }).id));
  }

  async deleteExpired(
    nowIsoOrSignal: string | AbortSignal = new Date().toISOString(),
    maybeSignal?: AbortSignal,
  ): Promise<number> {
    // Cleanup-timer contract: an AbortSignal as first argument is the
    // cancellation signal, NOT the SQL cutoff (previously binding a signal
    // object as the cutoff silently swept nothing). Aborted => no sweep.
    const signal =
      nowIsoOrSignal instanceof AbortSignal ? nowIsoOrSignal : maybeSignal;
    const nowIso =
      nowIsoOrSignal instanceof AbortSignal ? new Date().toISOString() : nowIsoOrSignal;
    signal?.throwIfAborted();
    // FK order inside ONE transaction: tokens referencing expired snapshots
    // first, then the snapshots, then any remaining expired tokens (local
    // GC only). A failure mid-purge rolls the whole sweep back instead of
    // leaving a half-purged state.
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `DELETE FROM authorization_tokens WHERE snapshot_id IN
             (SELECT id FROM snapshots WHERE expires_at <= ?)`,
        )
        .run(nowIso);
      const res = this.db.prepare(DELETE_EXPIRED_SNAPSHOTS_SQL).run(nowIso);
      this.db
        .prepare("DELETE FROM authorization_tokens WHERE expires_at <= ?")
        .run(nowIso);
      this.db.exec("COMMIT");
      return Number(res.changes);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Purge expired authorization tokens (local GC; snapshot rows are the security boundary). */
  deleteExpiredAuthorizationTokens(nowIso: string): number {
    const res = this.db
      .prepare("DELETE FROM authorization_tokens WHERE expires_at <= ?")
      .run(nowIso);
    return Number(res.changes);
  }

  async insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void> {
    this.db.prepare(INSERT_AUTHORIZATION_TOKEN_SQL).run(
        row.token_hash,
        row.snapshot_id,
        row.action_ref,
        row.target_origin,
        row.method,
        row.fields_hash,
        row.principal_hash,
        row.expires_at,
      );
  }

  async consumeAuthorizationToken(input: ConsumeAuthorizationInput): Promise<boolean> {
    const res = this.db.prepare(CONSUME_AUTHORIZATION_TOKEN_SQL).run(
        input.tokenHash,
        input.nowIso,
        input.snapshotId,
        input.actionRef,
        input.targetOrigin,
        input.fieldsHash,
        input.principalHash,
      );
    return Number(res.changes) === 1;
  }
}
