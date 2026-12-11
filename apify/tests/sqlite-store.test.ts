/**
 * Storage-equivalence tests for the node:sqlite adapter: the embedded schema
 * must match the shipped D1 migration files object-for-object, and the store
 * must preserve owner isolation, lazy expiry, immutable inserts, and atomic
 * single-use authorization-token consumption.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import type { Snapshot } from "../../src/types/index";
import { type SqliteSnapshotStore, SQLITE_MIGRATIONS, SqliteSnapshotStore as Store } from "../src/sqlite-store";

const OWNER = "owner-a";
const OTHER = "owner-b";

function snapshot(id: string, owner: string): Snapshot {
  const now = new Date().toISOString();
  return {
    id,
    owner_hash: owner,
    source_url: "http://93.184.216.34/article",
    fetched_at: now,
    expires_at: new Date(Date.now() + 900_000).toISOString(),
    markdown: "md",
    metadata: { trust_level: "untrusted", source_url: "http://93.184.216.34/article", encoding_used: "utf-8" },
    actions: [],
    limitations: [],
    truncated: false,
  };
}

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

describe("sqlite schema equivalence with D1 migrations", () => {
  it("embedded schema matches migrations/*.sql object-for-object", () => {
    const normalize = (sql: string): string =>
      sql.toLowerCase().replace(/if not exists/g, "").replace(/\s+/g, " ").trim();

    const fromFiles = new DatabaseSync(":memory:");
    for (const file of ["0001_initial.sql", "0002_authorization_tokens.sql", "0003_snapshot_content_html.sql"]) {
      fromFiles.exec(readFileSync(join(process.cwd(), "..", "migrations", file), "utf8"));
    }
    const fromEmbedded = new DatabaseSync(":memory:");
    for (const migration of SQLITE_MIGRATIONS) fromEmbedded.exec(migration.sql);

    const objects = (db: DatabaseSync): string[] =>
      (
        db
          .prepare(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY name",
          )
          .all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>
      ).map((r) => `${r.type}:${r.name}:${r.tbl_name}:${normalize(r.sql)}`);

    expect(objects(fromEmbedded)).toEqual(objects(fromFiles));
    const columns = (db: DatabaseSync, table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns(fromEmbedded, "snapshots")).toEqual(columns(fromFiles, "snapshots"));
    expect(columns(fromEmbedded, "authorization_tokens")).toEqual(columns(fromFiles, "authorization_tokens"));
    fromFiles.close();
    fromEmbedded.close();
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
    const expired = snapshot("old", OWNER);
    expired.expires_at = new Date(Date.now() - 1000).toISOString();
    s.insertSnapshotRow({
      id: "old", owner_hash: OWNER, source_url: expired.source_url, fetched_at: expired.fetched_at,
      expires_at: expired.expires_at, markdown: "m", metadata_json: "{}", actions_json: "[]",
      limitations_json: "[]", truncated: 0, content_html: "",
    });
    expect(await s.getSnapshotRow("old", OWNER)).toBeNull();
    await s.insertSnapshot({ snapshot: snapshot("live", OWNER), contentHtml: "", ttlSeconds: 900 });
    s.insertSnapshotRow({
      id: "old2", owner_hash: OWNER, source_url: expired.source_url, fetched_at: expired.fetched_at,
      expires_at: expired.expires_at, markdown: "m", metadata_json: "{}", actions_json: "[]",
      limitations_json: "[]", truncated: 0, content_html: "",
    });
    expect(await s.deleteExpired()).toBe(1);
    expect((await s.getSnapshotRow("live", OWNER))?.id).toBe("live");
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
