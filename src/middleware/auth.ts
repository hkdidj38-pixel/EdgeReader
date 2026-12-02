/**
 * Responsibility: Bearer auth middleware. Verifies the caller's API key against the
 * SHA-256 hashes in API_KEYS_HASHED (comma-separated), then binds owner/principal hashes
 * to the request context. Never logs tokens.
 */

import type { MiddlewareHandler } from "hono";
import type { Env } from "../config";
import { ApiError } from "../core/errors";
import { sha256Hex } from "../security/authorization";

export function authMiddleware(env: Env): MiddlewareHandler {
  const allowed = new Set(
    (env.API_KEYS_HASHED ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match?.[1]) throw new ApiError("ACCESS_DENIED", "Missing bearer token.");
    const hash = await sha256Hex(match[1]);
    if (!allowed.has(hash)) throw new ApiError("ACCESS_DENIED", "Invalid API key.");
    c.set("ownerHash" as never, hash as never);
    c.set("principalHash" as never, hash as never);
    await next();
  };
}
