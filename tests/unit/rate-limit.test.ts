/**
 * Responsibility: Unit tests for the isolate-local rate limiter — per-key / anonymous /
 * per-destination-host bucket isolation, window expiry (injected clock), and bounded bucket
 * memory (EDR-001, EDR-005). Offline.
 */
import { describe, expect, it } from "vitest";
import { createRateLimiter, type RateLimitConfig } from "../../src/security/rate-limit";

function tinyConfig(overrides: Partial<RateLimitConfig> = {}): RateLimitConfig {
  return {
    perKey: 3,
    perIp: 5,
    perHost: 2,
    windowMs: 60_000,
    maxConcurrency: 2,
    maxBuckets: 8,
    ...overrides,
  };
}

describe("rate limiter identity buckets", () => {
  it("isolates per-key buckets (two owners do not share)", () => {
    const limiter = createRateLimiter(tinyConfig());
    expect(limiter.checkIdentity("owner-a", "203.0.113.1").allowed).toBe(true);
    expect(limiter.checkIdentity("owner-a", "203.0.113.1").allowed).toBe(true);
    expect(limiter.checkIdentity("owner-a", "203.0.113.1").allowed).toBe(true);
    expect(limiter.checkIdentity("owner-a", "203.0.113.1").allowed).toBe(false);
    // Different owner: fresh bucket.
    expect(limiter.checkIdentity("owner-b", "203.0.113.1").allowed).toBe(true);
  });

  it("isolates anonymous requests from owner buckets", () => {
    const limiter = createRateLimiter(tinyConfig());
    // Exhaust owner-a's key bucket.
    for (let i = 0; i < 3; i++) limiter.checkIdentity("owner-a", "203.0.113.1");
    expect(limiter.checkIdentity("owner-a", "203.0.113.1").allowed).toBe(false);
    // Anonymous from the same IP is a separate policy and still allowed.
    expect(limiter.checkAnonymous("203.0.113.1").allowed).toBe(true);
  });

  it("anonymous bucket saturates at its own limit", () => {
    const limiter = createRateLimiter(tinyConfig({ perIp: 4 }));
    for (let i = 0; i < 4; i++) {
      expect(limiter.checkAnonymous("203.0.113.9").allowed).toBe(true);
    }
    const denied = limiter.checkAnonymous("203.0.113.9");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);
  });

  it("isolates per-destination-host buckets", () => {
    const limiter = createRateLimiter(tinyConfig());
    expect(limiter.checkHost("example.com").allowed).toBe(true);
    expect(limiter.checkHost("example.com").allowed).toBe(true);
    expect(limiter.checkHost("example.com").allowed).toBe(false);
    // A different destination host has its own bucket.
    expect(limiter.checkHost("other.example.net").allowed).toBe(true);
  });

  it("expires buckets when the window passes (injected clock)", () => {
    let now = 1_000_000;
    const limiter = createRateLimiter(tinyConfig(), () => now);
    for (let i = 0; i < 3; i++) expect(limiter.checkIdentity("k", "ip").allowed).toBe(true);
    expect(limiter.checkIdentity("k", "ip").allowed).toBe(false);
    now += 60_001;
    expect(limiter.checkIdentity("k", "ip").allowed).toBe(true);
  });

  it("bounds bucket memory: expired entries are swept, then oldest-first eviction", () => {
    let now = 0;
    const limiter = createRateLimiter(tinyConfig({ maxBuckets: 4, perKey: 100 }), () => now);
    // Fill 4 buckets.
    limiter.checkIdentity("a", "ip1");
    limiter.checkIdentity("b", "ip2");
    limiter.checkHost("h1.example");
    limiter.checkHost("h2.example");
    expect(limiter.bucketCount()).toBe(4);
    // A 5th bucket evicts the oldest (a / ip1).
    limiter.checkIdentity("c", "ip3");
    expect(limiter.bucketCount()).toBe(4);
    // "a"'s bucket was evicted, so owner a gets a fresh window (allowed again).
    expect(limiter.checkIdentity("a", "ip1").allowed).toBe(true);
    // Advancing time past the window and adding a bucket sweeps expired entries first.
    now += 61_000;
    limiter.checkIdentity("d", "ip4");
    expect(limiter.bucketCount()).toBeLessThanOrEqual(4);
  });

  it("enforces the concurrency cap", () => {
    const limiter = createRateLimiter(tinyConfig({ maxConcurrency: 1 }));
    expect(limiter.acquire()).toBe(true);
    expect(limiter.acquire()).toBe(false);
    limiter.release();
    expect(limiter.acquire()).toBe(true);
    limiter.release();
  });

  it("never allows a negative or zero retry-after", () => {
    const limiter = createRateLimiter(tinyConfig());
    for (let i = 0; i < 3; i++) limiter.checkIdentity("k", "ip");
    const denied = limiter.checkIdentity("k", "ip");
    expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);
  });
});
