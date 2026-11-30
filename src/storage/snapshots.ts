/**
 * Responsibility: D1 snapshot CRUD, TTL, and owner checks.
 */

export async function insertSnapshot(
  db: D1Database,
  id: string,
  ownerHash: string,
  sourceUrl: string,
  markdown: string,
): Promise<void> {
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 900000).toISOString();
  await db
    .prepare(
      "INSERT INTO snapshots (id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated) VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(id, ownerHash, sourceUrl, now, exp, markdown, "{}", "[]", "[]", 0)
    .run();
}

export async function getSnapshot(
  db: D1Database,
  id: string,
  ownerHash: string,
): Promise<Record<string, unknown> | null> {
  const row = await db
    .prepare("SELECT * FROM snapshots WHERE id=? AND owner_hash=?")
    .bind(id, ownerHash)
    .first();
  if (!row) return null;
  if (new Date(String(row.expires_at)) <= new Date()) {
    await db.prepare("DELETE FROM snapshots WHERE id=?").bind(id).run();
    return null;
  }
  return row as Record<string, unknown>;
}
