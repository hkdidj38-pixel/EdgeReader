/**
 * Responsibility: Durable Apify persistence layer over the local SQLite store.
 *
 * GUARANTEES / NON-GUARANTEES (explicit — D1 semantics are NOT fully portable):
 * - Snapshot CONTENT is durable: every acknowledged snapshot row is written to
 *   the Apify Key-Value Store (default store of the run) under
 *   `snapshot_<id>` AFTER the local SQLite insert; if the KV write fails the
 *   SQLite row is deleted (compensating rollback) and the write throws, so no
 *   snapshot is ever acknowledged without a durable copy. Writes are
 *   idempotent by key (same id + same row).
 * - Reads fall back SQLite -> KV: a KV hit is shape-validated, owner-checked,
 *   and expiry-checked before hydration into SQLite. Corrupt or expired KV
 *   records fail closed (treated as absent; the poisoned/expired key is
 *   deleted best-effort).
 * - The SQLite FILE is never shared or synchronized between runs/instances.
 *   Each Server Actor run owns its file; cross-run durability comes only from
 *   KV reads. Concurrent writers in different runs can therefore both write
 *   KV keys (disjoint UUID keys, no lost update), but last-writer-wins per key
 *   applies to any same-id rewrite (snapshot ids are fresh UUIDs, so in
 *   practice keys are write-once).
 * - AUTHORIZATION TOKENS ARE EPHEMERAL: they live only in local SQLite and
 *   are deliberately NOT mirrored/restored via KV. After a restart an
 *   outstanding POST token is unknown and POST fails closed
 *   (AUTHORIZATION_INVALID) instead of risking replay across instances
 *   without a cross-instance compare-and-swap primitive. This is weaker
 *   availability than D1 (tokens do not survive restart) but never weaker
 *   safety: single-use within the owning process remains atomic.
 * - deleteExpired purges SQLite rows and their KV keys (expired KV records
 *   also fail closed on read if a purge delete failed).
 * - Extraction RESULTS for batch runs go to the Apify Dataset (router/main);
 *   this store persists only server-mode snapshots.
 */

import type {
  AuthorizationTokenRow,
  ConsumeAuthorizationInput,
  InsertSnapshotInput,
  SnapshotRow,
  SnapshotStore,
} from "../../src/storage/store";
import { snapshotRowForInsert } from "../../src/storage/store";
import type { SqliteSnapshotStore } from "./sqlite-store";

/** Minimal Apify Key-Value Store port (adapted from Actor.openKeyValueStore() in server.ts). */
export interface KvPort {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export function snapshotKvKey(id: string): string {
  return `snapshot_${id}`;
}

const ROW_STRING_FIELDS = [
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

function asValidRow(value: unknown, expectedId: string): SnapshotRow | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  for (const field of ROW_STRING_FIELDS) {
    if (typeof rec[field] !== "string") return null;
  }
  if (rec["id"] !== expectedId) return null;
  if (rec["truncated"] !== 0 && rec["truncated"] !== 1) return null;
  return rec as unknown as SnapshotRow;
}

export class DurableSnapshotStore implements SnapshotStore {
  constructor(
    private readonly sqlite: SqliteSnapshotStore,
    private readonly kv: KvPort,
  ) {}

  async insertSnapshot(input: InsertSnapshotInput): Promise<void> {
    const row = snapshotRowForInsert(input, new Date());
    this.sqlite.insertSnapshotRow(row);
    try {
      await this.kv.set(snapshotKvKey(row.id), row);
    } catch (err) {
      try {
        this.sqlite.deleteSnapshotRow(row.id);
      } catch {
        /* best-effort compensation; original error wins */
      }
      throw err;
    }
  }

  async getSnapshotRow(id: string, ownerHash: string): Promise<SnapshotRow | null> {
    const local = await this.sqlite.getSnapshotRow(id, ownerHash);
    if (local) return local;

    let raw: unknown;
    try {
      raw = await this.kv.get(snapshotKvKey(id));
    } catch {
      return null; // fail closed on KV read errors: indistinguishable from absent
    }
    if (raw === null || raw === undefined) return null;

    const row = asValidRow(raw, id);
    if (!row) {
      await this.deleteKvQuietly(id);
      return null;
    }
    if (row.owner_hash !== ownerHash) return null; // tenant isolation: never leak existence across owners
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await this.deleteKvQuietly(id);
      return null;
    }
    try {
      this.sqlite.insertSnapshotRow(row);
    } catch {
      // Concurrent hydration inserted it first: re-read locally.
      return this.sqlite.getSnapshotRow(id, ownerHash);
    }
    return row;
  }

  async deleteExpired(): Promise<number> {
    const nowIso = new Date().toISOString();
    const expiredIds = this.sqlite.listExpiredSnapshotIds(nowIso);
    const deleted = await this.sqlite.deleteExpired();
    for (const expiredId of expiredIds) {
      await this.deleteKvQuietly(expiredId);
    }
    return deleted;
  }

  async insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void> {
    await this.sqlite.insertAuthorizationToken(row);
  }

  async consumeAuthorizationToken(input: ConsumeAuthorizationInput): Promise<boolean> {
    return this.sqlite.consumeAuthorizationToken(input);
  }

  private async deleteKvQuietly(id: string): Promise<void> {
    try {
      await this.kv.delete(snapshotKvKey(id));
    } catch {
      /* expired/corrupt records also fail closed on read */
    }
  }
}
