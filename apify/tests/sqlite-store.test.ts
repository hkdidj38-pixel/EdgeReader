/**
 * Storage-equivalence tests for the node:sqlite adapter: the embedded schema
 * must reproduce itself object-for-object across fresh databases, and the store
 * must preserve owner isolation, lazy expiry, immutable inserts, and atomic
 * single-use authorization-token consumption.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { type SqliteSnapshotStore, SQLITE_MIGRATIONS, SqliteSnapshotStore as Store } from "../src/sqlite-store";
import { makeSnapshot } from "./test-helpers";

const OWNER = "owner-a";
const OTHER = "owner-b";
const snapshot = (id: string, owner: string) => makeSnapshot(id, owner);

function tokenRow(overrides: Partial<import("../../src/storage/store").AuthorizationTokenRow> = {}) {
  return {
    token_hash: "hash",
    snapshot_id: "snap1",
    action_ref: "act_1",
    target_origin: "http://93.184.216.34",
    method: "POST",
    fields_hash: "fh",
    principal_hash: OWNER,
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    ...overrides,
  };
}

describe("SQLite schema", () => {
  it("creates the required snapshot and authorization schema", () => {
    const db = new DatabaseSync(":memory:");
    for (const migration of SQLITE_MIGRATIONS) db.exec(migration.sql);
    const columns = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name: string}>).map((c) => c.name);
    expect(columns("snapshots")).toEqual(expect.arrayContaining(["id", "owner_hash", "expires_at", "content_html"]));
    expect(columns("authorization_tokens")).toEqual(expect.arrayContaining(["token_hash", "snapshot_id", "principal_hash", "expires_at", "used"]));
    db.close();
  });

  it("reopening an existing file applies migrations idempotently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "edgereader-sqlite-"));
    const path = join(dir, "store.sqlite");
    try {
      const first = Store.open(path);
      await first.insertSnapshot({ snapshot: snapshot("s1", OWNER), contentHtml: "<p>x</p>", ttlSeconds: 900 });
      first.close();
      const second = Store.open(path);
      const row = await second.getSnapshotRow("s1", OWNER);
      expect(row?.content_html).toBe("<p>x</p>");
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SqliteSnapshotStore semantics", () => {
  let store: SqliteSnapshotStore;
  const fresh = (): SqliteSnapshotStore => {
    store?.close();
    store = Store.open(":memory:");
    return store;
  };
  afterAll(() => store?.close());

  it("owner isolation: other owner reads null", async () => {
    const s = fresh();
    await s.insertSnapshot({ snapshot: snapshot("s1", OWNER), contentHtml: "", ttlSeconds: 900 });
    expect(await s.getSnapshotRow("s1", OTHER)).toBeNull();
    expect((await s.getSnapshotRow("s1", OWNER))?.id).toBe("s1");
  });

  it("duplicate insert fails (immutable rows)", async () => {
    const s = fresh();
    await s.insertSnapshot({ snapshot: snapshot("s1", OWNER), contentHtml: "", ttlSeconds: 900 });
    await expect(
      s.insertSnapshot({ snapshot: snapshot("s1", OWNER), contentHtml: "", ttlSeconds: 900 }),
    ).rejects.toThrow();
  });

  it("lazy expiry deletes and reads null; deleteExpired sweeps", async () => {
    const s = fresh();
    // Valid-but-expired rows (strictly valid shape + TTL window, expiry past).
    const expiredRow = (id: string) => ({
      id, owner_hash: OWNER, source_url: "http://93.184.216.34/article",
      fetched_at: new Date(Date.now() - 2000).toISOString(),
      expires_at: new Date(Date.now() - 1000).toISOString(),
      markdown: "m",
      metadata_json: JSON.stringify({
        trust_level: "untrusted",
        source_url: "http://93.184.216.34/article",
        encoding_used: "utf-8",
      }),
      actions_json: "[]", limitations_json: "[]", truncated: 0, content_html: "",
    });
    s.insertSnapshotRow(expiredRow("old"));
    expect(await s.getSnapshotRow("old", OWNER)).toBeNull();
    await s.insertSnapshot({ snapshot: snapshot("live", OWNER), contentHtml: "", ttlSeconds: 900 });
    s.insertSnapshotRow(expiredRow("old2"));
    expect(await s.deleteExpired()).toBe(1);
    expect((await s.getSnapshotRow("live", OWNER))?.id).toBe("live");
  });

  // Cleanup-timer contract alignment: an AbortSignal first argument is
  // the cancellation signal (not the SQL cutoff); aborted sweeps no-op.
  it("deleteExpired(signal) sweeps with default cutoff; aborted signal rejects", async () => {
    const s = fresh();
    const expiredRow = (id: string) => ({
      id, owner_hash: OWNER, source_url: "http://93.184.216.34/article",
      fetched_at: new Date(Date.now() - 2000).toISOString(),
      expires_at: new Date(Date.now() - 1000).toISOString(),
      markdown: "m",
      metadata_json: JSON.stringify({
        trust_level: "untrusted",
        source_url: "http://93.184.216.34/article",
        encoding_used: "utf-8",
      }),
      actions_json: "[]", limitations_json: "[]", truncated: 0, content_html: "",
    });
    s.insertSnapshotRow(expiredRow("sig-old"));
    expect(await s.deleteExpired(new AbortController().signal)).toBe(1);
    s.insertSnapshotRow(expiredRow("sig-old2"));
    const aborted = new AbortController();
    aborted.abort();
    await expect(s.deleteExpired(aborted.signal)).rejects.toThrow();
    // Nothing was swept by the aborted call: row still sweepable by cutoff.
    expect(await s.deleteExpired()).toBe(1);
  });

  it("authorization consume is atomic: bindings, single-use, replay denied", async () => {
    const s = fresh();
    await s.insertSnapshot({ snapshot: snapshot("snap1", OWNER), contentHtml: "", ttlSeconds: 900 });
    await s.insertAuthorizationToken(tokenRow());
    const attempt = (over: Partial<import("../../src/storage/store").ConsumeAuthorizationInput>) =>
      s.consumeAuthorizationToken({
        tokenHash: "hash", nowIso: new Date().toISOString(), snapshotId: "snap1",
        actionRef: "act_1", targetOrigin: "http://93.184.216.34", fieldsHash: "fh",
        principalHash: OWNER, ...over,
      });
    expect(await attempt({ fieldsHash: "wrong" })).toBe(false); // mismatch does not consume
    expect(await attempt({ principalHash: OTHER })).toBe(false);
    expect(await attempt({})).toBe(true);
    expect(await attempt({})).toBe(false); // replay
  });

  it("invalidates tokens at startup without deleting snapshots", async () => {
    const s = fresh();
    await s.insertSnapshot({ snapshot: snapshot("snap1", OWNER), contentHtml: "", ttlSeconds: 900 });
    await s.insertAuthorizationToken(tokenRow());
    s.invalidateAuthorizationTokens();
    expect(await s.consumeAuthorizationToken({
      tokenHash: "hash", nowIso: new Date().toISOString(), snapshotId: "snap1",
      actionRef: "act_1", targetOrigin: "http://93.184.216.34", fieldsHash: "fh", principalHash: OWNER,
    })).toBe(false);
    expect(await s.getSnapshotRow("snap1", OWNER)).not.toBeNull();
  });

  it("server restart invalidates outstanding tokens on reopening the same database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "edgereader-restart-"));
    const path = join(dir, "store.sqlite");
    try {
      const first = Store.openForServer(path);
      await first.insertSnapshot({ snapshot: snapshot("snap1", OWNER), contentHtml: "", ttlSeconds: 900 });
      await first.insertAuthorizationToken(tokenRow());
      first.close();
      const restarted = Store.openForServer(path);
      expect(await restarted.consumeAuthorizationToken({
        tokenHash: "hash", nowIso: new Date().toISOString(), snapshotId: "snap1",
        actionRef: "act_1", targetOrigin: "http://93.184.216.34", fieldsHash: "fh", principalHash: OWNER,
      })).toBe(false);
      expect(await restarted.getSnapshotRow("snap1", OWNER)).not.toBeNull();
      restarted.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("expired authorization token cannot be consumed", async () => {
    const s = fresh();
    await s.insertSnapshot({ snapshot: snapshot("snap1", OWNER), contentHtml: "", ttlSeconds: 900 });
    await s.insertAuthorizationToken(tokenRow({ expires_at: new Date(Date.now() - 1000).toISOString() }));
    expect(
      await s.consumeAuthorizationToken({
        tokenHash: "hash", nowIso: new Date().toISOString(), snapshotId: "snap1",
        actionRef: "act_1", targetOrigin: "http://93.184.216.34", fieldsHash: "fh", principalHash: OWNER,
      }),
    ).toBe(false);
  });
});
