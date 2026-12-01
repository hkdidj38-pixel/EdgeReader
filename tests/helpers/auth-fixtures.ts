/**
 * Responsibility: Shared offline auth fixtures/helpers for the auth unit and security tests.
 */
export interface ErrorBody {
  error: { code: string; message: string; request_id: string; retryable: boolean };
}

/** SHA-256 hex digest of a UTF-8 string (matches src/middleware/auth.ts). */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Build the worker env with a single hashed key. */
export async function envWith(hash: string): Promise<{ API_KEYS_HASHED: string }> {
  return { API_KEYS_HASHED: hash };
}

/** `Authorization: Bearer <key>` header map. */
export function bearer(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}` };
}

/** `X-Api-Key: <key>` header map. */
export function xApiKey(key: string): Record<string, string> {
  return { "X-Api-Key": key };
}
