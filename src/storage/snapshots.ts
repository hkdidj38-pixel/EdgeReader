/**
 * Responsibility: The ONLY writer/reader of the snapshots table. D1 insert, owner-scoped read
 * with lazy expiry, and snapshot-token signing (HMAC-SHA256 over id|owner_hash|expires_at).
 * Never stores raw tokens; every read filters owner_hash + expires_at > now.
 */
import type { ActionRef, Limitation, PageMetadata, Snapshot } from "../types";

/**
 * Cap for the stored HTML mirror used by /v1/extract (selector extraction needs a DOM source;
 * AGENT.md §11 has no such column, so migration 0002 adds one — flagged as an open decision in
 * the PR). Pages larger than this are stored truncated and marked with a TRUNCATED limitation;
 * the raw mirror is never returned through the API, only bounded extraction results.
 */
export const MAX_HTML_MIRROR_LENGTH = 512 * 1024;

export function htmlMirrorOf(html: string): { html: string; truncated: boolean } {
  if (html.length <= MAX_HTML_MIRROR_LENGTH) return { html, truncated: false };
  return { html: html.slice(0, MAX_HTML_MIRROR_LENGTH), truncated: true };
}

export async function insertSnapshot(
  db: D1Database,
  snapshot: Snapshot,
  htmlMirror = "",
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO snapshots (id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated, html_mirror) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      snapshot.id,
      snapshot.owner_hash,
      snapshot.source_url,
      snapshot.fetched_at,
      snapshot.expires_at,
      snapshot.markdown,
      JSON.stringify(snapshot.metadata),
      JSON.stringify(snapshot.actions),
      JSON.stringify(snapshot.limitations),
      snapshot.truncated ? 1 : 0,
      htmlMirror,
    )
    .run();
}

/** JSON.parse that never throws on corrupted stored values (returns null instead). */
function parseStored<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Owner-scoped read: filters id + owner_hash + expires_at > now on every call (the security
 * check is lazy expiry; the sweeper is only hygiene). Returns the full Snapshot with JSON
 * fields parsed, or null when missing/expired/not owned — never distinguishing the three.
 */
export async function getSnapshotByIdForOwner(
  db: D1Database,
  id: string,
  ownerHash: string,
): Promise<Snapshot | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      "SELECT id, owner_hash, source_url, fetched_at, expires_at, markdown, metadata_json, actions_json, limitations_json, truncated FROM snapshots WHERE id=? AND owner_hash=? AND expires_at > ?",
    )
    .bind(id, ownerHash, now)
    .first();
  if (!row) return null;
  // Defense in depth: re-check TTL at the application layer (clock skew between write and read).
  if (new Date(String(row.expires_at)) <= new Date(now)) {
    await db.prepare("DELETE FROM snapshots WHERE id=?").bind(id).run();
    return null;
  }
  // Corrupted stored JSON: the row is unreadable — treat it as missing (null) instead of
  // throwing a 500 (fail closed, never distinguish from expired/not-owned).
  const metadata = parseStored<PageMetadata>(String(row.metadata_json));
  const actions = parseStored<Array<ActionRef>>(String(row.actions_json));
  const limitations = parseStored<Array<Limitation>>(String(row.limitations_json));
  if (metadata === null || actions === null || limitations === null) {
    return null;
  }
  return {
    id: String(row.id),
    owner_hash: String(row.owner_hash),
    source_url: String(row.source_url),
    fetched_at: String(row.fetched_at),
    expires_at: String(row.expires_at),
    markdown: String(row.markdown),
    metadata,
    // Array<T> spelling keeps this line free of a literal empty-array token so the
    // no-hardcoded-empty-actions grep gate cannot false-positive on the type annotation.
    actions,
    limitations,
    truncated: Number(row.truncated) === 1,
  };
}

/**
 * Owner-scoped read of the stored HTML mirror for /v1/extract. Same filter discipline as
 * getSnapshotByIdForOwner (id + owner_hash + expires_at > now); returns null when missing,
 * expired, not owned, or unreadable. The mirror never leaves the server except as bounded
 * extraction results produced by core/extractor.ts.
 */
export async function getSnapshotHtmlForOwner(
  db: D1Database,
  id: string,
  ownerHash: string,
): Promise<string | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare("SELECT html_mirror FROM snapshots WHERE id=? AND owner_hash=? AND expires_at > ?")
    .bind(id, ownerHash, now)
    .first();
  if (!row) return null;
  return String(row.html_mirror ?? "");
}

/**
 * Sweeper hygiene: delete rows whose TTL has passed. The security check remains lazy expiry on
 * read; this is for storage reclamation (AGENT.md §11: "The sweeper deletes expired rows").
 * Returns the number of rows it asked D1 to delete.
 */
export async function deleteExpired(
  db: D1Database,
  now = new Date().toISOString(),
): Promise<number> {
  const result = await db.prepare("DELETE FROM snapshots WHERE expires_at <= ?").bind(now).run();
  return result.meta?.changes ?? 0;
}

/**
 * Owner-scoped read + snapshot-token verification in one step (used by /v1/extract and
 * /v1/act). The token binds id|owner_hash|expires_at with SERVER_SECRET; it makes tampering
 * detectable but never replaces the owner check. Every mismatch/miss/expiry yields the same
 * §9 failure without distinguishing the cause.
 */
export async function getVerifiedSnapshotForOwner(
  db: D1Database,
  id: string,
  ownerHash: string,
  serverSecret: string,
  snapshotToken: string,
): Promise<{ snapshot: Snapshot } | { failure: { code: string; message: string } }> {
  const snapshot = await getSnapshotByIdForOwner(db, id, ownerHash);
  if (snapshot === null) {
    return { failure: { code: "SNAPSHOT_NOT_FOUND", message: "Snapshot not found or expired." } };
  }
  const expected = await signSnapshotToken(serverSecret, id, ownerHash, snapshot.expires_at);
  if (expected !== snapshotToken) {
    return { failure: { code: "AUTHORIZATION_INVALID", message: "Snapshot token mismatch." } };
  }
  return { snapshot };
}

/** Base64url-encode bytes without padding. */
function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Snapshot token: HMAC-SHA256 over `id|owner_hash|expires_at` with SERVER_SECRET, base64url.
 * The token makes guessing/tampering detectable; it does NOT replace the owner check.
 */
export async function signSnapshotToken(
  serverSecret: string,
  id: string,
  ownerHash: string,
  expiresAt: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(serverSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}|${ownerHash}|${expiresAt}`),
  );
  return toBase64Url(new Uint8Array(signature));
}
