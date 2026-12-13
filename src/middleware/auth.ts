/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: API-key auth middleware guarding every /v1/* route. Accepts
 * `Authorization: Bearer <key>` or `X-Api-Key: <key>`, SHA-256 hashes the presented
 * key, and compares it (case-insensitive hex) against the deployment's
 * `API_KEYS_HASHED` set (comma-separated hashes). Fails closed (ACCESS_DENIED 403)
 * when no keys are configured or the key is missing/invalid, and answers every denial
 * with a `WWW-Authenticate` challenge. Binds owner/principal hashes to the request
 * context. Never logs the raw key.
 */

import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../config";
import { ApiError } from "../core/errors";
import { sha256Hex } from "../security/authorization";

const DENY_CHALLENGE = 'Bearer realm="edge-reader"';

/**
 * Parse the configured hashed keys: comma-separated hex hashes. Whitespace around each
 * entry is ignored; empty entries are dropped.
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
 * The Bearer regex is strict (\S+): a key with trailing or embedded whitespace is
 * malformed and yields no match, so the request is denied rather than hashed.
 */
function extractPresentedKey(header: (name: string) => string | undefined): string | null {
  const authorization = header("Authorization");
  if (authorization !== undefined) {
    const match = /^Bearer\s+(\S+)$/.exec(authorization);
    if (match?.[1] !== undefined) return match[1];
  }
  const apiKey = header("X-Api-Key");
  if (apiKey !== undefined && apiKey !== "") return apiKey;
  return null;
}

/** Uniform denial path: anonymous throttle (if provided), then the 403 challenge. */
function denyAccess(c: Context, anonThrottle?: (c: Context) => void): never {
  if (anonThrottle) anonThrottle(c);
  c.header("WWW-Authenticate", DENY_CHALLENGE);
  throw new ApiError("ACCESS_DENIED", "A valid API key is required.");
}

/**
 * Auth middleware. `anonThrottle` (optional) applies the separate anonymous rate-limit
 * policy on the denial path so unauthenticated hammering is throttled per IP.
 */
export function authMiddleware(env: Env, anonThrottle?: (c: Context) => void): MiddlewareHandler {
  const configured = parseHashedKeys(env.API_KEYS_HASHED);
  return async (c, next) => {
    // Fail closed: no configured keys means every request is denied.
    if (configured.size === 0) denyAccess(c, anonThrottle);
    const presented = extractPresentedKey((name) => c.req.header(name));
    if (presented === null) denyAccess(c, anonThrottle);
    const hash = await sha256Hex(presented);
    if (!configured.has(hash)) denyAccess(c, anonThrottle);
    c.set("ownerHash" as never, hash as never);
    c.set("principalHash" as never, hash as never);
    await next();
  };
}
