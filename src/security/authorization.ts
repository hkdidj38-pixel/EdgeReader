/**
 * Responsibility: HMAC mint/verify of single-use POST authorization tokens bound to
 * snapshot/action/origin/method/fields/principal/nonce/expiry (AGENT.md §8.5). Server secret
 * only; tokens are stored as SHA-256 hashes; consumption is atomic (single UPDATE guarded by
 * used=0); raw tokens are never logged. POST runs only when POST_FORMS=authorized_only; deny
 * categories stay denied even with a token (enforced in the action map and routes/act.ts).
 */
import { sha256Hex } from "../middleware/auth";

const TOKEN_TTL_MS = 5 * 60 * 1000; // §8.5: 5-minute expiry
const TOKEN_VERSION = "v1";

export interface AuthorizationError {
  error: { code: "AUTHORIZATION_INVALID" | "INVALID_INPUT"; message: string };
}

/** Canonical field serialization: keys sorted, `key=value` lines (§8.5 SHA-256 of field list). */
export function canonicalFieldsHash(fields: Record<string, string>): Promise<string> {
  const canonical = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key] ?? ""}`)
    .join("\n");
  return sha256Hex(canonical);
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(serverSecret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(serverSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return base64url(new Uint8Array(signature));
}

export interface MintInput {
  serverSecret: string;
  snapshotId: string;
  actionRef: string;
  targetOrigin: string;
  /** Canonical fields bound into the token (hash-only at rest). */
  fields: Record<string, string>;
  principalHash: string;
  db: D1Database;
  now?: number;
}

export interface MintedToken {
  token: string;
  expires_at: string;
  fields_hash: string;
}

/**
 * Mint a single-use token: HMAC-SHA256 over
 * `v1|snapshot_id|action_ref|target_origin|POST|fields_hash|principal_hash|nonce|expiry_ms`.
 * The stored row keeps only SHA-256(token). Raw token is returned exactly once.
 */
export async function mintAuthorizationToken(input: MintInput): Promise<MintedToken> {
  const now = input.now ?? Date.now();
  const expiryMs = now + TOKEN_TTL_MS;
  const nonce = crypto.randomUUID();
  const fieldsHash = await canonicalFieldsHash(input.fields);
  const payload = [
    TOKEN_VERSION,
    input.snapshotId,
    input.actionRef,
    input.targetOrigin,
    "POST",
    fieldsHash,
    input.principalHash,
    nonce,
    String(expiryMs),
  ].join("|");
  const signature = await hmac(input.serverSecret, payload);
  // Self-contained token: signature.nonce.expiry (all base64url-safe strings).
  const token = `${signature}.${base64url(new TextEncoder().encode(nonce))}.${expiryMs}`;
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(expiryMs).toISOString();
  await input.db
    .prepare(
      "INSERT INTO authorization_tokens (token_hash, snapshot_id, action_ref, target_origin, method, fields_hash, principal_hash, expires_at, used) VALUES (?,?,?,?,?,?,?,?,0)",
    )
    .bind(
      tokenHash,
      input.snapshotId,
      input.actionRef,
      input.targetOrigin,
      "POST",
      fieldsHash,
      input.principalHash,
      expiresAt,
    )
    .run();
  return { token, expires_at: expiresAt, fields_hash: fieldsHash };
}

export interface ConsumeInput {
  db: D1Database;
  serverSecret: string;
  token: string;
  snapshotId: string;
  actionRef: string;
  targetOrigin: string;
  /** The fields as presented at act time (bound via hash). */
  fields: Record<string, string>;
  principalHash: string;
  now?: number;
}

/** Parse the self-contained token; null when malformed. */
function parseToken(token: string): { signature: string; nonce: string; expiryMs: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [signature, nonceB64, expiryRaw] = parts as [string, string, string];
  if (!/^\d+$/.test(expiryRaw)) return null;
  try {
    const nonce = new TextDecoder().decode(
      Uint8Array.from(atob(nonceB64.replace(/-/g, "+").replace(/_/g, "/")), (ch) =>
        ch.charCodeAt(0),
      ),
    );
    if (nonce === "") return null;
    return { signature, nonce, expiryMs: Number(expiryRaw) };
  } catch {
    return null;
  }
}

/**
 * Verify + atomically consume a token. Every mismatch — HMAC, expiry, binding, owner, replay —
 * yields AUTHORIZATION_INVALID without performing any upstream request.
 */
export async function consumeAuthorizationToken(
  input: ConsumeInput,
): Promise<AuthorizationError | { ok: true }> {
  const parsed = parseToken(input.token);
  if (parsed === null) {
    return { error: { code: "AUTHORIZATION_INVALID", message: "Malformed authorization token." } };
  }
  const now = input.now ?? Date.now();
  if (parsed.expiryMs <= now) {
    return { error: { code: "AUTHORIZATION_INVALID", message: "Authorization token expired." } };
  }

  // Recompute the HMAC over the presented binding; mismatch (wrong secret, snapshot, action,
  // origin, fields, principal) is indistinguishable by design.
  const fieldsHash = await canonicalFieldsHash(input.fields);
  const payload = [
    TOKEN_VERSION,
    input.snapshotId,
    input.actionRef,
    input.targetOrigin,
    "POST",
    fieldsHash,
    input.principalHash,
    parsed.nonce,
    String(parsed.expiryMs),
  ].join("|");
  const expected = await hmac(input.serverSecret, payload);
  // Compare digests (double hash) so the comparison does not leak prefix equality timing.
  const [expectedDigest, presentedDigest] = await Promise.all([
    sha256Hex(expected),
    sha256Hex(parsed.signature),
  ]);
  if (expectedDigest !== presentedDigest) {
    return { error: { code: "AUTHORIZATION_INVALID", message: "Authorization token mismatch." } };
  }

  // Look up the stored row (hash only): unknown token -> invalid.
  const tokenHash = await sha256Hex(input.token);
  const row = await input.db
    .prepare(
      "SELECT token_hash, principal_hash, expires_at, used FROM authorization_tokens WHERE token_hash = ?",
    )
    .bind(tokenHash)
    .first();
  if (row === null) {
    return { error: { code: "AUTHORIZATION_INVALID", message: "Unknown authorization token." } };
  }
  // Defense in depth: the row binding must match the presented binding as well.
  if (String(row.principal_hash) !== input.principalHash) {
    return {
      error: { code: "AUTHORIZATION_INVALID", message: "Authorization token owner mismatch." },
    };
  }

  // Atomic single-use consumption: only one caller can flip used 0 -> 1.
  const consumed = await input.db
    .prepare("UPDATE authorization_tokens SET used = 1 WHERE token_hash = ? AND used = 0")
    .bind(tokenHash)
    .run();
  if ((consumed.meta?.changes ?? 0) !== 1) {
    return {
      error: { code: "AUTHORIZATION_INVALID", message: "Authorization token already used." },
    };
  }

  return { ok: true };
}
