/**
 * Durable-store tests: KV is the durable snapshot-content tier (survives a
 * lost SQLite file), owner isolation and expiry are enforced on the KV path,
 * corrupt records fail closed, KV write failure rolls back the SQLite row,
 * and authorization tokens deliberately do NOT survive restart (fail closed).
 */
import { describe, expect, it, vi } from "vitest";
import type { SnapshotRow } from "../../src/storage/store";
import { DurableSnapshotStore, snapshotKvKey } from "../src/durable-store";
import { SqliteSnapshotStore } from "../src/sqlite-store";
import { MapKvPort as MapKv, makeSnapshot } from "./test-helpers";

const OWNER = "owner-a";
const snapshot = (id: string) => makeSnapshot(id, OWNER, "http://93.184.216.34/a");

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

  it("KV write failure throws and leaves no SQLite row (KV-first ordering)", async () => {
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
      fetched_at: new Date(Date.now() - 2000).toISOString(), expires_at: new Date(Date.now() - 1000).toISOString(),
      markdown: "m",
      metadata_json: JSON.stringify({
        trust_level: "untrusted",
        source_url: "http://93.184.216.34/a",
        encoding_used: "utf-8",
      }),
      actions_json: "[]", limitations_json: "[]",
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

  it("keeps snapshots that expire during the sweep indexed until the next sweep", async () => {
    const sqlite = SqliteSnapshotStore.open(":memory:");
    const kv = new MapKv();
    const store = new DurableSnapshotStore(sqlite, kv);
    const start = new Date("2026-01-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    try {
      await store.insertSnapshot({ snapshot: snapshot("early"), contentHtml: "", ttlSeconds: 1 });
      await store.insertSnapshot({ snapshot: snapshot("late"), contentHtml: "", ttlSeconds: 3 });
      vi.setSystemTime(start.getTime() + 2000);
      const remove = kv.delete.bind(kv);
      const mock = vi.spyOn(kv, "delete").mockImplementationOnce(async (key) => {
        await remove(key);
        vi.setSystemTime(start.getTime() + 4000);
      });
      expect(await store.deleteExpired()).toBe(1);
      expect(sqlite.listExpiredSnapshotIds(new Date().toISOString())).toEqual(["late"]);
      expect(kv.map.has(snapshotKvKey("late"))).toBe(true);
      mock.mockRestore();
      expect(await store.deleteExpired()).toBe(1);
      expect(kv.map.has(snapshotKvKey("late"))).toBe(false);
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it("reconciles unread expired keys after restart and keeps unexpired and unrelated records", async () => {
    const firstSqlite = SqliteSnapshotStore.open(":memory:");
    const kv = new MapKv();
    const first = new DurableSnapshotStore(firstSqlite, kv);
    await first.insertSnapshot({ snapshot: snapshot("unread"), contentHtml: "", ttlSeconds: 900 });
    await first.insertSnapshot({ snapshot: snapshot("live"), contentHtml: "", ttlSeconds: 900 });
    const oldKey = snapshotKvKey("unread");
    const row = kv.map.get(oldKey) as SnapshotRow;
    kv.map.set(oldKey, { ...row, fetched_at: "2020-01-01T00:00:00.000Z", expires_at: "2020-01-01T00:15:00.000Z" });
    kv.map.set("unrelated", row);
    firstSqlite.close();

    const freshSqlite = SqliteSnapshotStore.open(":memory:");
    try {
      const restarted = new DurableSnapshotStore(freshSqlite, kv);
      expect(await restarted.deleteExpired()).toBe(0);
      expect(kv.map.has(oldKey)).toBe(false);
      expect(kv.map.has(snapshotKvKey("live"))).toBe(true);
      expect(kv.map.has("unrelated")).toBe(true);
    } finally {
      freshSqlite.close();
    }
  });

  it("rejects oversized generated action maps before writing either tier", async () => {
    const sqlite = SqliteSnapshotStore.open(":memory:");
    const kv = new MapKv();
    const store = new DurableSnapshotStore(sqlite, kv);
    try {
      const page = snapshot("large");
      page.actions = Array.from({ length: 2000 }, (_, i) => ({
        ref: `act_${i}`, kind: "link", method: "GET", target_url: page.source_url + "/" + "a".repeat(600),
        target_origin: new URL(page.source_url).origin, cross_origin: false, risk: "low", hash: "hash",
      }));
      await expect(store.insertSnapshot({ snapshot: page, contentHtml: "", ttlSeconds: 900 }))
        .rejects.toMatchObject({ code: "RESOURCE_LIMIT_EXCEEDED", status: 413 });
      expect(kv.map.size).toBe(0);
      expect(await sqlite.getSnapshotRow(page.id, OWNER)).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  // F3: malformed expiry must fail closed — a NaN expiry previously compared
  // as "not expired" forever.
  it("KV record with malformed expiry fails closed", async () => {
    const kv = new MapKv();
    const row = {
      id: "badexp", owner_hash: OWNER, source_url: "http://93.184.216.34/a",
      fetched_at: new Date().toISOString(), expires_at: "not-a-date",
      markdown: "m",
      metadata_json: JSON.stringify({ trust_level: "untrusted", source_url: "http://93.184.216.34/a", encoding_used: "utf-8" }),
      actions_json: "[]", limitations_json: "[]", truncated: 0, content_html: "",
    };
    await kv.set(snapshotKvKey("badexp"), row);
    const store = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    expect(await store.getSnapshotRow("badexp", OWNER)).toBeNull();
  });

  it("KV record with corrupt JSON fields or impossible TTL window fails closed", async () => {
    const kv = new MapKv();
    const base = {
      owner_hash: OWNER, source_url: "http://93.184.216.34/a",
      fetched_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      markdown: "m", actions_json: "[]", limitations_json: "[]", truncated: 0, content_html: "",
    };
    await kv.set(snapshotKvKey("badjson"), { id: "badjson", ...base, metadata_json: "{corrupt" });
    await kv.set(snapshotKvKey("badwrap"), {
      id: "badwrap", ...base, metadata_json: JSON.stringify({ trust_level: "trusted", source_url: base.source_url }),
    });
    await kv.set(snapshotKvKey("badttl"), {
      id: "badttl", ...base,
      fetched_at: new Date(Date.now() - 7_200_000).toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      metadata_json: JSON.stringify({ trust_level: "untrusted", source_url: base.source_url, encoding_used: "utf-8" }),
    });
    const store = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    expect(await store.getSnapshotRow("badjson", OWNER)).toBeNull();
    expect(await store.getSnapshotRow("badwrap", OWNER)).toBeNull();
    expect(await store.getSnapshotRow("badttl", OWNER)).toBeNull();
  });

  // F4: a snapshot must not be readable while its durable write is pending.
  it("concurrent read during pending KV write fails closed; readable after", async () => {
    const kv = new MapKv();
    kv.setDelayMs = 150;
    const store = new DurableSnapshotStore(SqliteSnapshotStore.open(":memory:"), kv);
    const pending = store.insertSnapshot({
      snapshot: snapshot("inflight"), contentHtml: "<p>x</p>", ttlSeconds: 900,
    });
    expect(await store.getSnapshotRow("inflight", OWNER)).toBeNull();
    await pending;
    expect((await store.getSnapshotRow("inflight", OWNER))?.id).toBe("inflight");
  });

  // F4: ambiguous write (record landed, caller saw an error): insert throws,
  // nothing is acknowledged locally; the KV orphan is unreachable via the API
  // because no snapshot token is ever minted for it.
  it("ambiguous KV write throws and acknowledges nothing locally", async () => {
    const kv = new MapKv();
    kv.failSetAfterWrite = true;
    const sqlite = SqliteSnapshotStore.open(":memory:");
    const store = new DurableSnapshotStore(sqlite, kv);
    await expect(
      store.insertSnapshot({ snapshot: snapshot("ambig"), contentHtml: "", ttlSeconds: 900 }),
    ).rejects.toThrow("outcome unknown");
    expect(await sqlite.getSnapshotRow("ambig", OWNER)).toBeNull();
    sqlite.close();
  });

  // F4: failed KV deletions are discoverable (deleteExpired throws) and
  // retryable on the next sweep without losing track of the ids.
  it("failed KV delete in deleteExpired throws, then retries successfully", async () => {
    const kv = new MapKv();
    const sqlite = SqliteSnapshotStore.open(":memory:");
    const store = new DurableSnapshotStore(sqlite, kv);
    sqlite.insertSnapshotRow({
      id: "exp1", owner_hash: OWNER, source_url: "http://93.184.216.34/a",
      fetched_at: new Date(Date.now() - 2000).toISOString(),
      expires_at: new Date(Date.now() - 1000).toISOString(),
      markdown: "m",
      metadata_json: JSON.stringify({ trust_level: "untrusted", source_url: "http://93.184.216.34/a", encoding_used: "utf-8" }),
      actions_json: "[]", limitations_json: "[]", truncated: 0, content_html: "",
    });
    await kv.set(snapshotKvKey("exp1"), { id: "exp1" });
    kv.failDelete = true;
    await expect(store.deleteExpired()).rejects.toThrow("cleanup incomplete");
    expect(store.pendingKvDeleteCount()).toBe(1);
    kv.failDelete = false;
    await store.deleteExpired();
    expect(store.pendingKvDeleteCount()).toBe(0);
    expect(kv.map.has(snapshotKvKey("exp1"))).toBe(false);
    sqlite.close();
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
