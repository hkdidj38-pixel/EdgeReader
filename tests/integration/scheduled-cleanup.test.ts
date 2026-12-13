/** Expired snapshot cleanup runs on startup and leaves live rows intact. */
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CLEANUP_INTERVAL_MS, startCleanupTimer } from "../../apify/src/server";
import { SqliteSnapshotStore } from "../../apify/src/sqlite-store";

describe("snapshot cleanup", () => {
  it("uses an hourly default cleanup interval", () => {
    expect(DEFAULT_CLEANUP_INTERVAL_MS).toBe(60 * 60 * 1000);
  });
  it("deletes expired snapshots while preserving live snapshots on startup", async () => {
    const store = SqliteSnapshotStore.open(":memory:");
    const query = store.db.prepare(`INSERT INTO snapshots
      (id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, content_html)
      VALUES (?, 'owner', 'https://example.com/', ?, ?, '', '{}', '[]', '[]', 0, '')`);
    query.run(
      "expired",
      new Date(Date.now() - 120000).toISOString(),
      new Date(Date.now() - 60000).toISOString(),
    );
    query.run("live", new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
    const stop = startCleanupTimer({ deleteExpired: () => store.deleteExpired() });
    await vi.waitFor(() =>
      expect(
        store.db.prepare("SELECT id FROM snapshots WHERE id=?").get("expired"),
      ).toBeUndefined(),
    );
    expect(store.db.prepare("SELECT id FROM snapshots WHERE id=?").get("live")).toBeDefined();
    await stop();
    store.close();
  });
});
