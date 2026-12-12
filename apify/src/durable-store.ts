/**
 * Responsibility: Durable Apify persistence layer over the local SQLite store.
 *
 * GUARANTEES / NON-GUARANTEES (explicit — the former shared database semantics are NOT fully portable):
 * - DURABILITY MODEL (F2): cross-run recovery works ONLY when the KvPort is
 *   backed by an explicitly configured NAMED Key-Value Store (see
 *   EDGE_READER_KV_STORE in main.ts/server.ts). The Apify SDK's default store
 *   (`Actor.openKeyValueStore()` with no argument) is associated with the
 *   current run and does NOT persist across replacement runs, so this layer
 *   is never wired to it in production. Local/test wiring with an in-memory
 *   port simulates a named store only.
 * - WRITE ORDERING (F4): the KV record is written FIRST and the SQLite row
 *   second. A snapshot therefore never becomes locally readable before its
 *   durable copy exists, and no compensating rollback is needed on the
 *   common failure paths:
 *     * KV write throws (before/ambiguous): SQLite is untouched and the
 *       insert throws. The snapshot id is never returned to a caller (the
 *       token is minted only after insert succeeds), so a possibly-written
 *       KV orphan is unreachable, expires within its TTL window, and fails
 *       closed on any later read. No in-process delete is attempted because
 *       an ambiguous failure cannot distinguish "not written" from
 *       "written but unacknowledged" — deleting could remove good data.
 *     * KV succeeds, SQLite insert throws (e.g. duplicate id race): the
 *       error propagates, but the KV copy remains valid durable data and a
 *       later read hydrates it. There is no acknowledged-but-lost state.
 *   In-process, ids with a write in flight are tracked (`pendingWrites`):
 *   concurrent reads of such an id fail closed (null) until the write
 *   resolves. Cross-process visibility during a KV PUT is bounded by the
 *   single-record atomicity of the store API itself (a record is exposed
 *   only once its PUT completes); this layer additionally exposes no
 *   partial records because it validates strictly on read (below).
 * - VALIDATION (F3): KV records are shape-validated (`isValidSnapshotRow`:
 *   strict ISO timestamps, TTL window, parseable JSON fields, field/total
 *   size caps, untrusted metadata bound to source_url) before hydration.
 *   Invalid records fail closed (read as absent) and are deleted
 *   best-effort; owner mismatch never deletes another tenant's record.
 * - CLEANUP (F4): deleteExpired deletes KV keys for expired ids and
 *   collects failures into `pendingKvDeletes`, retried on the next sweep.
 *   It throws after attempting all deletions (and after the SQLite purge,
 *   which is atomic in one transaction) if any KV deletion failed, so
 *   failures are discoverable in logs rather than silently dropped. A
 *   restart loses the in-memory retry set, so each sweep also reconciles
 *   snapshot keys in the named store, including records no run has read.
 *   The KV API offers no multi-key transaction or
 *   compare-and-swap; this design assumes only per-record atomicity.
 * - The SQLite FILE is never shared or synchronized between runs/instances.
 *   Each Server Actor run owns its file; cross-run durability comes only
 *   from KV reads. Concurrent writers in different runs use disjoint UUID
 *   keys (write-once), so no lost update arises in practice.
 * - AUTHORIZATION TOKENS ARE EPHEMERAL: they live only in local SQLite and
 *   are deliberately NOT mirrored/restored via KV. After a restart an
 *   outstanding POST token is unknown and POST fails closed
 *   (AUTHORIZATION_INVALID) instead of risking replay across instances
 *   without a cross-instance compare-and-swap primitive. This is weaker
 *   availability than a shared database (tokens do not survive restart) but never weaker
 *   safety: single-use within the owning process remains atomic.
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
import { assertSnapshotActionSize, isValidSnapshotRow, snapshotRowForInsert } from "../../src/storage/store";
import type { SqliteSnapshotStore } from "./sqlite-store";

/** Minimal Apify Key-Value Store port (adapted from Actor.openKeyValueStore() in server.ts). */
export interface KvPort {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix: string): AsyncIterable<string>;
}

const SNAPSHOT_PREFIX = "snapshot_";

export function snapshotKvKey(id: string): string {
  return SNAPSHOT_PREFIX + id;
}

export class DurableSnapshotStore implements SnapshotStore {
  /** Ids whose durable KV write is currently in flight in this process. */
  private readonly pendingWrites = new Set<string>();
  /** Expired/corrupt KV keys whose deletion failed; retried on next sweep. */
  private readonly pendingKvDeletes = new Set<string>();

  constructor(
    private readonly sqlite: SqliteSnapshotStore,
    private readonly kv: KvPort,
  ) {}

  /** Number of KV deletions awaiting retry (tests/observability). */
  pendingKvDeleteCount(): number {
    return this.pendingKvDeletes.size;
  }

  async insertSnapshot(input: InsertSnapshotInput): Promise<void> {
    const row = snapshotRowForInsert(input, new Date());
    assertSnapshotActionSize(row);
    if (!isValidSnapshotRow(row, row.id)) {
      throw new Error("snapshot row failed validation; refusing to persist");
    }
    this.pendingWrites.add(row.id);
    try {
      // Durable write FIRST: nothing is readable locally before this resolves.
      await this.kv.set(snapshotKvKey(row.id), row);
    } finally {
      this.pendingWrites.delete(row.id);
    }
    // If this throws the KV copy remains valid durable data (see header);
    // the error propagates and no token is minted by the caller.
    this.sqlite.insertSnapshotRow(row);
  }

  async getSnapshotRow(id: string, ownerHash: string): Promise<SnapshotRow | null> {
    // A write in flight in this process is not yet durable: fail closed
    // rather than serving a snapshot whose KV write may still fail.
    if (this.pendingWrites.has(id)) return null;

    const local = await this.sqlite.getSnapshotRow(id, ownerHash);
    if (local) return local;

    let raw: unknown;
    try {
      raw = await this.kv.get(snapshotKvKey(id));
    } catch {
      return null; // fail closed on KV read errors: indistinguishable from absent
    }
    if (raw === null || raw === undefined) return null;

    if (!isValidSnapshotRow(raw, id)) {
      await this.tryDeleteKv(id);
      return null;
    }
    const row = raw;
    if (row.owner_hash !== ownerHash) return null; // tenant isolation: never leak existence across owners
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await this.tryDeleteKv(id);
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

  async deleteExpired(signal?: AbortSignal): Promise<number> {
    const cutoff = new Date();
    const nowIso = cutoff.toISOString();
    signal?.throwIfAborted();
    const attempted = new Set([
      ...this.pendingKvDeletes,
      ...this.sqlite.listExpiredSnapshotIds(nowIso),
    ]);
    for (const id of attempted) {
      signal?.throwIfAborted();
      await this.tryDeleteKv(id);
    }
    signal?.throwIfAborted();
    const deleted = await this.sqlite.deleteExpired(nowIso);

    // Local SQLite may be fresh after a replacement run. Enumerate only
    // snapshot keys, streaming pages so the scan does not materialize the store.
    signal?.throwIfAborted();
    for await (const key of this.kv.keys(SNAPSHOT_PREFIX)) {
      signal?.throwIfAborted();
      const id = key.slice(SNAPSHOT_PREFIX.length);
      if (attempted.has(id) || this.pendingWrites.has(id)) continue;
      const row = await this.kv.get(key);
      signal?.throwIfAborted();
      if (isValidSnapshotRow(row, id) && Date.parse(row.expires_at) <= cutoff.getTime()) {
        await this.tryDeleteKv(id);
        signal?.throwIfAborted();
      }
    }
    if (this.pendingKvDeletes.size > 0) {
      throw new Error(
        `snapshot cleanup incomplete: ${this.pendingKvDeletes.size} KV deletion(s) pending retry`,
      );
    }
    return deleted;
  }

  async insertAuthorizationToken(row: AuthorizationTokenRow): Promise<void> {
    await this.sqlite.insertAuthorizationToken(row);
  }

  async consumeAuthorizationToken(input: ConsumeAuthorizationInput): Promise<boolean> {
    return this.sqlite.consumeAuthorizationToken(input);
  }

  /** Delete one KV key; on failure remember the id for the next sweep. */
  private async tryDeleteKv(id: string): Promise<boolean> {
    try {
      await this.kv.delete(snapshotKvKey(id));
      this.pendingKvDeletes.delete(id);
      return true;
    } catch {
      this.pendingKvDeletes.add(id);
      return false;
    }
  }

}
