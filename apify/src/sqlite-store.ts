/**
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
 * shared-file synchronized between Actor runs/instances (unsafe); durable
 * snapshot content is mirrored to Apify KV by durable-store.ts.
 */

import { DatabaseSync } from "node:sqlite";
import type {
  AuthorizationTokenRow,
  ConsumeAuthorizationInput,
  InsertSnapshotInput,
  SnapshotRow,
  SnapshotStore,
} from "../../src/storage/store";
import { snapshotRowForInsert } from "../../src/storage/store";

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

const SELECT_COLS =
  "id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html";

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

  close(): void {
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

  /** Insert a fully-formed row (used for KV hydration). Throws on duplicate id. */
  insertSnapshotRow(row: SnapshotRow): SnapshotRow {
    this.db
      .prepare(
        `INSERT INTO snapshots (${SELECT_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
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
    this.insertSnapshotRow(snapshotRowForInsert(input, new Date()));
  }

  /** Delete one snapshot row by id (compensating rollback for durable writes). */
  deleteSnapshotRow(id: string): void {
    this.db.prepare("DELETE FROM snapshots WHERE id=?").run(id);
  }

  async getSnapshotRow(id: string, ownerHash: string): Promise<SnapshotRow | null> {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLS} FROM snapshots WHERE id=? AND owner_hash=?`)
      .get(id, ownerHash) as SnapshotRow | undefined;
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      this.db.prepare("DELETE FROM authorization_tokens WHERE snapshot_id=?").run(id);
      this.deleteSnapshotRow(id);
      return null;
    }
    return row;
  }

  /** Ids of expired snapshots (durable layer needs them to purge KV copies). */
  listExpiredSnapshotIds(nowIso: string): string[] {
    return this.db
      .prepare("SELECT id FROM snapshots WHERE expires_at <= ?")
      .all(nowIso)
      .map((r) => String((r as { id: unknown }).id));
  }

  async deleteExpired(): Promise<number> {
    const nowIso = new Date().toISOString();
    // FK order: tokens referencing expired snapshots must go first, then the
    // snapshots, then any remaining expired tokens (local GC only).
    this.db
      .prepare(
        `DELETE FROM authorization_tokens WHERE snapshot_id IN
           (SELECT id FROM snapshots WHERE expires_at <= ?)`,
      )
      .run(nowIso);
    const res = this.db.prepare("DELETE FROM snapshots WHERE expires_at <= ?").run(nowIso);
    this.deleteExpiredAuthorizationTokens(nowIso);
    return Number(res.changes);
  }

  /** Purge expired authorization tokens (local GC; snapshot rows are the security boundary). */
  deleteExpiredAuthorizationTokens(nowIso: string): number {
    const res = this.db
      .prepare("DELETE FROM authorization_tokens WHERE expires_at <= ?")
      .run(nowIso);
    return Number(res.changes);
  }

  async insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO authorization_tokens
          (token_hash, snapshot_id, action_ref, target_origin, method, fields_hash, principal_hash, expires_at, used)
         VALUES (?,?,?,?,?,?,?,?,0)`,
      )
      .run(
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
    const res = this.db
      .prepare(
        `UPDATE authorization_tokens
         SET used=1
         WHERE token_hash=?
           AND used=0
           AND expires_at > ?
           AND snapshot_id=?
           AND action_ref=?
           AND target_origin=?
           AND method='POST'
           AND fields_hash=?
           AND principal_hash=?`,
      )
      .run(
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
