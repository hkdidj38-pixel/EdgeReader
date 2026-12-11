/**
 * Durable-store tests: KV is the durable snapshot-content tier (survives a
 * lost SQLite file), owner isolation and expiry are enforced on the KV path,
 * corrupt records fail closed, KV write failure rolls back the SQLite row,
 * and authorization tokens deliberately do NOT survive restart (fail closed).
 */
import { describe, expect, it } from "vitest";
import type { SnapshotRow } from "../../src/storage/store";
import type { Snapshot } from "../../src/types/index";
import { DurableSnapshotStore, type KvPort, snapshotKvKey } from "../src/durable-store";
import { SqliteSnapshotStore } from "../src/sqlite-store";

class MapKv implements KvPort {
  readonly map = new Map<string, unknown>();
  failSet = false;
  async get(key: string): Promise<unknown> {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async set(key: string, value: unknown): Promise<void> {
    if (this.failSet) throw new Error("kv down");
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

const OWNER = "owner-a";

function snapshot(id: string): Snapshot {
  const now = new Date().toISOString();
  return {
    id, owner_hash: OWNER, source_url: "http://93.184.216.34/a", fetched_at: now,
    expires_at: new Date(Date.now() + 900_000).toISOString(), markdown: "md",
    metadata: { trust_level: "untrusted", source_url: "http://93.184.216.34/a", encoding_used: "utf-8" },
    actions: [], limitations: [], truncated: false,
  };
}

describe("DurableSnapshotStore", () => {
  it("snapshot survives SQLite loss via KV hydration", async () => {
    const kv = new MapKv();
    const first = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    await first.insertSnapshot({ snapshot: snapshot("s1"), contentHtml: "<p>hi</p>", ttlSeconds: 900 });
    expect(kv.map.has(snapshotKvKey("s1"))).toBe(true);

    const restarted = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    const row = await restarted.getSnapshotRow("s1", OWNER);
    expect(row?.content_html).toBe("<p>hi</p>");
    expect(await restarted.getSnapshotRow("s1", "other-owner")).toBeNull();
  });

  it("KV write failure rolls back SQLite and throws", async () => {
    const kv = new MapKv();
    kv.failSet = true;
    const sqlite = SqliteSnapshotStore.open(":memory:");
    const store = new DurableSnapshotStore(sqlite, kv);
    await expect(
      store.insertSnapshot({ snapshot: snapshot("s1"), contentHtml: "", ttlSeconds: 900 }),
    ).rejects.toThrow("kv down");
    expect(await sqlite.getSnapshotRow("s1", OWNER)).toBeNull();
    sqlite.close();
  });

  it("corrupt KV record fails closed and is purged", async () => {
    const kv = new MapKv();
    await kv.set(snapshotKvKey("bad"), "not-a-row");
    const store = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    expect(await store.getSnapshotRow("bad", OWNER)).toBeNull();
    expect(kv.map.has(snapshotKvKey("bad"))).toBe(false);
  });

  it("expired KV record reads null; deleteExpired purges KV key", async () => {
    const kv = new MapKv();
    const store = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    await store.insertSnapshot({ snapshot: snapshot("live"), contentHtml: "", ttlSeconds: 900 });
    const expiredRow: SnapshotRow = {
      id: "gone", owner_hash: OWNER, source_url: "http://93.184.216.34/a",
      fetched_at: new Date().toISOString(), expires_at: new Date(Date.now() - 1000).toISOString(),
      markdown: "m", metadata_json: "{}", actions_json: "[]", limitations_json: "[]",
      truncated: 0, content_html: "",
    };
    await kv.set(snapshotKvKey("gone"), expiredRow);
    expect(await store.getSnapshotRow("gone", OWNER)).toBeNull();

    // Expire the live row in both tiers by rewriting its KV/SQLite expiry via ttl trick:
    // simplest deterministic check: deleteExpired removes sqlite-expired rows + KV keys.
    const sqlite2 = SqliteSnapshotStore.open(":memory:");
    const store2 = new DurableSnapshotStore(sqlite2, kv);
    sqlite2.insertSnapshotRow(expiredRow);
    await kv.set(snapshotKvKey("gone"), expiredRow);
    expect(await store2.deleteExpired()).toBe(1);
    expect(kv.map.has(snapshotKvKey("gone"))).toBe(false);
    sqlite2.close();
    void store;
  });

  it("authorization tokens do not survive restart (fail closed, no replay)", async () => {
    const kv = new MapKv();
    const first = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    await first.insertSnapshot({ snapshot: snapshot("snap1"), contentHtml: "", ttlSeconds: 900 });
    await first.insertAuthorizationToken({
      token_hash: "h", snapshot_id: "snap1", action_ref: "act_1",
      target_origin: "http://93.184.216.34", method: "POST", fields_hash: "fh",
      principal_hash: OWNER, expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    const restarted = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    // Snapshot content hydrates, but the token is unknown in the new process.
    expect((await restarted.getSnapshotRow("snap1", OWNER))?.id).toBe("snap1");
    expect(
      await restarted.consumeAuthorizationToken({
        tokenHash: "h", nowIso: new Date().toISOString(), snapshotId: "snap1",
        actionRef: "act_1", targetOrigin: "http://93.184.216.34", fieldsHash: "fh", principalHash: OWNER,
      }),
    ).toBe(false);
  });
});
