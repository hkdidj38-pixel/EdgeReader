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
  CONSUME_AUTHORIZATION_TOKEN_SQL,
  type ConsumeAuthorizationInput,
  type D1DatabaseLike,
  DELETE_EXPIRED_SNAPSHOTS_SQL,
  DELETE_SNAPSHOT_SQL,
  INSERT_AUTHORIZATION_TOKEN_SQL,
  INSERT_SNAPSHOT_SQL,
  type InsertSnapshotInput,
  rowToSnapshot,
  SELECT_SNAPSHOT_SQL,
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
        await db.prepare(DELETE_SNAPSHOT_SQL).bind(id).run();
        return null;
      }
      return row;
    },

    async deleteExpired(): Promise<number> {
      const nowIso = new Date().toISOString();
      const res = await db.prepare(DELETE_EXPIRED_SNAPSHOTS_SQL).bind(nowIso).run();
      return res.meta?.changes ?? 0;
    },

    async insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void> {
      await db
        .prepare(INSERT_AUTHORIZATION_TOKEN_SQL)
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
        .prepare(CONSUME_AUTHORIZATION_TOKEN_SQL)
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
