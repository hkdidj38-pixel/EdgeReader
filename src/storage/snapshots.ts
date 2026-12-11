/**
 * Responsibility: Cloudflare D1 implementation of the SnapshotStore port
 * (store.ts) — the Worker-side ONLY reader/writer of the snapshots and
 * authorization_tokens tables. The Apify Node.js runtime provides its own
 * implementation (apify/src/sqlite-store.ts) over the same SQL schema. This
 * module is reached only when a Worker D1 binding is present in env (the
 * Node.js runtime sets STORE instead and never touches it at runtime); it
 * contains no Cloudflare runtime imports. Legacy function signatures are
 * kept as thin delegates for existing callers.
 */

import {
  type AuthorizationTokenRow,
  type ConsumeAuthorizationInput,
  type D1DatabaseLike,
  type InsertSnapshotInput,
  rowToSnapshot,
  type SnapshotRow,
  type SnapshotStore,
  snapshotRowForInsert,
} from "./store";

export {
  type AuthorizationTokenRow,
  type ConsumeAuthorizationInput,
  type InsertSnapshotInput,
  MAX_CONTENT_HTML_BYTES,
  rowToSnapshot,
  type SnapshotRow,
  type SnapshotStore,
} from "./store";

const INSERT_SNAPSHOT_SQL = `INSERT INTO snapshots
  (id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html)
 VALUES (?,?,?,?,?,?,?,?,?,?,?)`;

const SELECT_SNAPSHOT_SQL =
  "SELECT id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html FROM snapshots WHERE id=? AND owner_hash=?";

export function createD1SnapshotStore(db: D1DatabaseLike): SnapshotStore {
  return {
    async insertSnapshot(input: InsertSnapshotInput): Promise<void> {
      const row = snapshotRowForInsert(input, new Date());
      await db
        .prepare(INSERT_SNAPSHOT_SQL)
        .bind(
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
        )
        .run();
    },

    async getSnapshotRow(id: string, ownerHash: string): Promise<SnapshotRow | null> {
      const row = await db.prepare(SELECT_SNAPSHOT_SQL).bind(id, ownerHash).first<SnapshotRow>();
      if (!row) return null;
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        await db.prepare("DELETE FROM snapshots WHERE id=?").bind(id).run();
        return null;
      }
      return row;
    },

    async deleteExpired(): Promise<number> {
      const nowIso = new Date().toISOString();
      const res = await db
        .prepare("DELETE FROM snapshots WHERE expires_at <= ?")
        .bind(nowIso)
        .run();
      return res.meta?.changes ?? 0;
    },

    async insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void> {
      await db
        .prepare(
          `INSERT INTO authorization_tokens
            (token_hash, snapshot_id, action_ref, target_origin, method, fields_hash, principal_hash, expires_at, used)
           VALUES (?,?,?,?,?,?,?,?,0)`,
        )
        .bind(
          row.token_hash,
          row.snapshot_id,
          row.action_ref,
          row.target_origin,
          row.method,
          row.fields_hash,
          row.principal_hash,
          row.expires_at,
        )
        .run();
    },

    async consumeAuthorizationToken(input: ConsumeAuthorizationInput): Promise<boolean> {
      const consumed = await db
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
        .bind(
          input.tokenHash,
          input.nowIso,
          input.snapshotId,
          input.actionRef,
          input.targetOrigin,
          input.fieldsHash,
          input.principalHash,
        )
        .run();
      return (consumed.meta?.changes ?? 0) === 1;
    },
  };
}

/* ------------------------- legacy delegates ------------------------- */

export async function insertSnapshot(
  db: D1DatabaseLike,
  input: InsertSnapshotInput,
): Promise<void> {
  await createD1SnapshotStore(db).insertSnapshot(input);
}

export async function getSnapshotRow(
  db: D1DatabaseLike,
  id: string,
  ownerHash: string,
): Promise<SnapshotRow | null> {
  return createD1SnapshotStore(db).getSnapshotRow(id, ownerHash);
}

export async function deleteExpired(db: D1DatabaseLike): Promise<number> {
  return createD1SnapshotStore(db).deleteExpired();
}

export async function getSnapshot(
  db: D1DatabaseLike,
  id: string,
  ownerHash: string,
): Promise<import("../types/index").Snapshot | null> {
  const row = await getSnapshotRow(db, id, ownerHash);
  return row ? rowToSnapshot(row) : null;
}
