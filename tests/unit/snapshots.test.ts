/**
 * Unit tests for storage/snapshots.ts: insert + owner-scoped read round-trip, owner filtering,
 * lazy expiry (defense-in-depth TTL re-check + delete), and the snapshot token signature.
 * Offline (in-memory fake D1 mirroring the module's SQL).
 */
import { describe, expect, it } from "vitest";
import {
  deleteExpired,
  getSnapshotByIdForOwner,
  getSnapshotHtmlForOwner,
  insertSnapshot,
  signSnapshotToken,
} from "../../src/storage/snapshots";
import type { Snapshot } from "../../src/types";
import { createFakeD1 } from "../helpers/snapshot-fixtures";

const OWNER = "ownerhash1";

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    owner_hash: OWNER,
    source_url: "https://example.com/a",
    fetched_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 900_000).toISOString(),
    markdown:
      "--- BEGIN UNTRUSTED WEBPAGE CONTENT ---\nhello\n--- END UNTRUSTED WEBPAGE CONTENT ---",
    metadata: {
      trust_level: "untrusted",
      source_url: "https://example.com/a",
      encoding_used: "utf-8",
    },
    actions: [
      {
        ref: "act_abc",
        kind: "post_form",
        method: "POST",
        target_url: "https://example.com/submit",
        target_origin: "https://example.com",
        cross_origin: false,
        risk: "low",
        fields: [
          {
            name: "title",
            type: "text",
            required: true,
            readonly: false,
            disabled: false,
            hidden: false,
          },
        ],
        hash: "deadbeef",
      },
    ],
    limitations: [],
    truncated: false,
    ...overrides,
  };
}

describe("snapshots storage", () => {
  it("insert + getSnapshotByIdForOwner round-trips the full Snapshot", async () => {
    const fake = createFakeD1();
    const original = snapshot();
    await insertSnapshot(fake.DB, original);
    const read = await getSnapshotByIdForOwner(fake.DB, original.id, OWNER);
    expect(read).not.toBeNull();
    expect(read?.id).toBe(original.id);
    expect(read?.markdown).toBe(original.markdown);
    expect(read?.metadata.trust_level).toBe("untrusted");
    expect(read?.actions[0]?.ref).toBe("act_abc");
    expect(read?.actions[0]?.fields?.[0]?.name).toBe("title");
    expect(read?.limitations).toEqual([]);
    expect(read?.truncated).toBe(false);
  });

  it("a different owner cannot read someone else's snapshot", async () => {
    const fake = createFakeD1();
    const original = snapshot();
    await insertSnapshot(fake.DB, original);
    expect(await getSnapshotByIdForOwner(fake.DB, original.id, "someone-else")).toBeNull();
  });

  it("unknown id -> null (not distinguished from expired)", async () => {
    const fake = createFakeD1();
    expect(await getSnapshotByIdForOwner(fake.DB, "nope", OWNER)).toBeNull();
  });

  it("stale row (expires_at passed between SQL filter and read) -> lazy delete + null", async () => {
    // Fake that skips the SQL expires_at filter: simulates clock skew between bind() and read.
    const deleted: string[] = [];
    const stale = snapshot({ expires_at: new Date(Date.now() - 1000).toISOString() });
    const row = {
      id: stale.id,
      owner_hash: stale.owner_hash,
      source_url: stale.source_url,
      fetched_at: stale.fetched_at,
      expires_at: stale.expires_at,
      markdown: stale.markdown,
      metadata_json: JSON.stringify(stale.metadata),
      actions_json: JSON.stringify(stale.actions),
      limitations_json: JSON.stringify(stale.limitations),
      truncated: 0,
    };
    const db = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            return {
              async run() {
                if (sql.includes("DELETE")) deleted.push(String(values[0]));
                return { success: true };
              },
              async first() {
                return sql.includes("SELECT") ? row : null;
              },
              async all() {
                return { results: [] };
              },
            };
          },
        };
      },
    } as unknown as D1Database;
    expect(await getSnapshotByIdForOwner(db, stale.id, stale.owner_hash)).toBeNull();
    expect(deleted).toEqual([stale.id]);
  });

  it("signSnapshotToken is base64url HMAC over id|owner_hash|expires_at", async () => {
    const token = await signSnapshotToken("secret", "id1", "owner1", "2026-01-01T00:00:00.000Z");
    expect(token).not.toContain("+");
    expect(token).not.toContain("/");
    expect(token).not.toContain("=");
    // Deterministic for the same inputs; differs for a different secret or payload.
    const again = await signSnapshotToken("secret", "id1", "owner1", "2026-01-01T00:00:00.000Z");
    expect(token).toBe(again);
    expect(await signSnapshotToken("other", "id1", "owner1", "2026-01-01T00:00:00.000Z")).not.toBe(
      token,
    );
    expect(await signSnapshotToken("secret", "id2", "owner1", "2026-01-01T00:00:00.000Z")).not.toBe(
      token,
    );
  });
});

describe("snapshots lifecycle", () => {
  it("corrupted stored JSON -> null (no throw, no 500, not distinguished from missing)", async () => {
    const fake = createFakeD1();
    const original = snapshot();
    await insertSnapshot(fake.DB, original, "<p>mirror</p>");
    // Corrupt one of the JSON columns in place.
    const row = fake.snapshots.get(original.id);
    if (row === undefined) throw new Error("row missing");
    row.actions_json = "{not valid json";
    expect(await getSnapshotByIdForOwner(fake.DB, original.id, OWNER)).toBeNull();
  });

  it("html mirror round-trips and is owner-scoped", async () => {
    const fake = createFakeD1();
    const original = snapshot();
    await insertSnapshot(fake.DB, original, "<p>stored mirror</p>");
    const mirror = await getSnapshotHtmlForOwner(fake.DB, original.id, OWNER);
    expect(mirror).toBe("<p>stored mirror</p>");
    expect(await getSnapshotHtmlForOwner(fake.DB, original.id, "someone-else")).toBeNull();
    expect(await getSnapshotHtmlForOwner(fake.DB, "missing", OWNER)).toBeNull();
  });

  it("expired snapshot -> html mirror also null (lazy expiry applies to every read)", async () => {
    const fake = createFakeD1();
    const original = snapshot({ expires_at: new Date(Date.now() - 5_000).toISOString() });
    await insertSnapshot(fake.DB, original, "<p>old</p>");
    expect(await getSnapshotHtmlForOwner(fake.DB, original.id, OWNER)).toBeNull();
  });

  it("deleteExpired removes only expired rows and reports the change count", async () => {
    const fake = createFakeD1();
    const live = snapshot();
    const dead = snapshot({
      id: "22222222-2222-4222-8222-222222222222",
      expires_at: new Date(Date.now() - 10_000).toISOString(),
    });
    await insertSnapshot(fake.DB, live, "<p>live</p>");
    await insertSnapshot(fake.DB, dead, "<p>dead</p>");
    const changes = await deleteExpired(fake.DB);
    expect(changes).toBe(1);
    expect(fake.snapshots.has(live.id)).toBe(true);
    expect(fake.snapshots.has(dead.id)).toBe(false);
  });

  it("deleteExpired with nothing expired deletes nothing", async () => {
    const fake = createFakeD1();
    const live = snapshot();
    await insertSnapshot(fake.DB, live);
    expect(await deleteExpired(fake.DB)).toBe(0);
    expect(fake.snapshots.has(live.id)).toBe(true);
  });
});
