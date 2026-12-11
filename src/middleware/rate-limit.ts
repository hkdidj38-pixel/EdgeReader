/**
 * Responsibility: Rate-limit middleware for authenticated principals (registered AFTER
 * auth so buckets key on the authenticated principalHash + client IP) plus the anonymous
 * throttle applied on the auth-failure path. 429 responses carry Retry-After /
 * X-RateLimit-Remaining / X-RateLimit-Reset and never disclose limit values in the body.
 * IP identity comes only from a trusted source: the edge-set cf-connecting-ip header
 * (Worker default) or a runtime-injected resolver (Node.js socket remote address).
 * Client-spoofable x-forwarded-for is never trusted on either runtime.
 */

import type { Context, MiddlewareHandler } from "hono";
import { ApiError } from "../core/errors";
import type { RateLimitDecision, RateLimiter } from "../security/rate-limit";

/** Runtime-injected client-IP resolver (Node.js: socket remote address via @hono/node-server conninfo). */
export type ClientIpResolver = (c: Context) => string;

/** Client IP from the edge-set header only; "unknown" when absent (e.g. local dev). A resolver, when injected, wins. */
export function clientIp(c: Context, resolver?: ClientIpResolver): string {
  if (resolver) return resolver(c);
  return c.req.header("cf-connecting-ip") ?? "unknown";
}

function applyRateLimitHeaders(c: Context, decision: RateLimitDecision): void {
  c.header("Retry-After", String(decision.retryAfterSec));
  c.header("X-RateLimit-Remaining", "0");
  c.header(
    "X-RateLimit-Reset",
    String(Math.ceil((Date.now() + decision.retryAfterSec * 1000) / 1000)),
  );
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
      applyRateLimitHeaders(c, decision);
      throw new ApiError("RATE_LIMITED", "Rate limit exceeded.");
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
      applyRateLimitHeaders(c, decision);
      throw new ApiError("RATE_LIMITED", "Rate limit exceeded.");
    }
  };
}
