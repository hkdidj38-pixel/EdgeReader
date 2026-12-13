/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Rate-limit middleware for authenticated principals (registered AFTER
 * auth so buckets key on the authenticated principalHash + client IP) plus the anonymous
 * throttle applied on the auth-failure path. 429 responses carry Retry-After /
 * X-RateLimit-Remaining / X-RateLimit-Reset and never disclose limit values in the body.
 * IP identity comes from a runtime-injected socket resolver, or a shared
 * unknown bucket when no trusted resolver is available. Client headers are never trusted.
 */

import type { Context, MiddlewareHandler } from "hono";
import { ApiError } from "../core/errors";
import type { RateLimiter } from "../security/rate-limit";

/** Runtime-injected client-IP resolver (Node.js: socket remote address via @hono/node-server conninfo). */
export type ClientIpResolver = (c: Context) => string;

/** Never trust caller-supplied IP headers when a socket resolver is unavailable. */
export function clientIp(c: Context, resolver?: ClientIpResolver): string {
  if (resolver) return resolver(c);
  return "unknown";
}

/**
 * Per-principal limiter. Must be registered after `authMiddleware` so `principalHash` is set;
 * if it is not, fail closed rather than bucketing on an untrusted identity.
 */
export function rateLimitMiddleware(
  limiter: RateLimiter,
  ipResolver?: ClientIpResolver,
): MiddlewareHandler {
  return async (c, next) => {
    const principal = c.get("principalHash" as never) as string | undefined;
    if (principal === undefined) {
      throw new ApiError("ACCESS_DENIED", "A valid API key is required.");
    }
    const decision = limiter.checkIdentity(principal, clientIp(c, ipResolver));
    if (!decision.allowed) {
      throw new ApiError(
        "RATE_LIMITED",
        "Rate limit exceeded.",
        undefined,
        undefined,
        decision.retryAfterSec,
      );
    }
    if (!limiter.acquire()) {
      throw new ApiError("RATE_LIMITED", "Too many concurrent requests.");
    }
    try {
      await next();
    } finally {
      limiter.release();
    }
  };
}

/**
 * Separate anonymous policy for requests that failed authentication: throttle repeated
 * unauthenticated attempts per IP before the 403 is returned.
 */
export function anonymousThrottle(
  limiter: RateLimiter,
  ipResolver?: ClientIpResolver,
): (c: Context) => void {
  return (c) => {
    const decision = limiter.checkAnonymous(clientIp(c, ipResolver));
    if (!decision.allowed) {
      throw new ApiError(
        "RATE_LIMITED",
        "Rate limit exceeded.",
        undefined,
        undefined,
        decision.retryAfterSec,
      );
    }
  };
}
