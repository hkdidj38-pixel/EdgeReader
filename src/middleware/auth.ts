/**
 * Responsibility: Hono auth middleware for /v1/*. Accepts `Authorization: Bearer <key>` or
 * `X-Api-Key: <key>`, SHA-256 hashes the presented key, and compares it (case-insensitive hex)
 * against the deployment's `API_KEYS_HASHED` set. Fails closed (ACCESS_DENIED 403) when no keys
 * are configured or the key is missing/invalid. Never logs the raw key.
 */

import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../types";

/** SHA-256 hex digest of a UTF-8 string. Exported so test fixtures hash the same way. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Parse the configured hashed keys. Format (Open decision): comma-separated hex hashes.
 * Whitespace around each entry is ignored; empty entries are dropped.
 */
function parseHashedKeys(raw: string | undefined): Set<string> {
  const keys = new Set<string>();
  if (raw === undefined) return keys;
  for (const entry of raw.split(",")) {
    const hash = entry.trim().toLowerCase();
    if (hash !== "") keys.add(hash);
  }
  return keys;
}

/**
 * Extract the presented key. `Authorization: Bearer <key>` wins; otherwise `X-Api-Key`.
 * The Bearer regex is strict (\S+): a key with trailing or embedded whitespace is malformed
 * and yields no match, so the request is denied rather than hashed.
 */
function extractPresentedKey(c: {
  req: { header: (name: string) => string | undefined };
}): string | null {
  const authorization = c.req.header("Authorization");
  if (authorization !== undefined) {
    const match = /^Bearer\s+(\S+)$/.exec(authorization);
    if (match?.[1] !== undefined) return match[1];
  }
  const apiKey = c.req.header("X-Api-Key");
  if (apiKey !== undefined && apiKey !== "") return apiKey;
  return null;
}

function accessDeniedBody(requestId: string): {
  error: { code: string; message: string; request_id: string; retryable: boolean };
} {
  return {
    error: {
      code: "ACCESS_DENIED",
      message: "A valid API key is required (Authorization: Bearer <key> or X-Api-Key).",
      request_id: requestId,
      retryable: false,
    },
  };
}

export const auth: MiddlewareHandler<AppEnv> = createMiddleware<AppEnv>(async (c, next) => {
  const requestId = `req_${crypto.randomUUID()}`;
  const configured = parseHashedKeys(c.env.API_KEYS_HASHED);

  // Single denial path: set the WWW-Authenticate challenge, then return ACCESS_DENIED.
  const deny = (): Response => {
    c.header("WWW-Authenticate", 'Bearer realm="edge-reader"');
    return c.json(accessDeniedBody(requestId), 403);
  };

  // Fail closed: no configured keys means every request is denied.
  if (configured.size === 0) {
    return deny();
  }

  const presented = extractPresentedKey(c);
  if (presented === null) {
    return deny();
  }

  const presentedHash = await sha256Hex(presented);
  if (!configured.has(presentedHash)) {
    return deny();
  }

  // Success path only: the SHA-256 of the presented key is the principal hash used as the
  // snapshot owner_hash. Never set on the denial paths (fail closed).
  c.set("principal_hash", presentedHash);
  await next();
});
