/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: process-local fixed-window limiter with per-key, per-IP, per-anonymous-IP
 * and per-destination-host buckets plus a global concurrency cap. Buckets are bounded
 * (expired entries are swept, then oldest-first eviction) so key cardinality cannot grow
 * memory indefinitely. Best-effort within a single Node process: this is NOT
 * a globally distributed limiter. Rejections map to 429 with Retry-After;
 * no limit values are disclosed in response bodies.
 */

export interface RateLimitConfig {
  perKey: number;
  perIp: number;
  perHost: number;
  windowMs: number;
  maxConcurrency: number;
  /** Hard bound on the number of in-memory buckets (memory guard for high-cardinality keys). */
  maxBuckets: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  perKey: 60,
  perIp: 120,
  perHost: 60,
  windowMs: 60_000,
  maxConcurrency: 32,
  maxBuckets: 4096,
};

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSec: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export interface RateLimiter {
  /** Per-owner + per-IP check for authenticated requests (runs after auth established identity). */
  checkIdentity(key: string, ip: string): RateLimitDecision;
  /** Separate policy for unauthenticated requests (anonymous IP bucket). */
  checkAnonymous(ip: string): RateLimitDecision;
  /** Per-destination-host check for outbound fetches; one call per hop, host from the validated canonical URL. */
  checkHost(host: string): RateLimitDecision;
  acquire(): boolean;
  release(): void;
  /** Number of live buckets (tests/observability only). */
  bucketCount(): number;
}

export function createRateLimiter(
  config: RateLimitConfig = DEFAULT_RATE_LIMIT,
  clock: () => number = Date.now,
): RateLimiter {
  const buckets = new Map<string, Window>();
  let concurrency = 0;

  /**
   * Keep bucket memory bounded: sweep expired entries, then evict
   * oldest-first among EVICTABLE classes only (`anon-ip:`/`ip:`).
   * Live `key:`/`host:` security buckets are never evicted by a flood of
   * distinct anonymous IPs (which would reset per-key/per-host windows);
   * protected classes may exceed the cap rather than lose enforcement.
   */
  const isProtected = (bucket: string): boolean =>
    bucket.startsWith("key:") || bucket.startsWith("host:");
  const boundBuckets = (now: number): void => {
    if (buckets.size < config.maxBuckets) return;
    for (const [bucket, w] of buckets) {
      if (w.resetAt <= now) buckets.delete(bucket);
    }
    while (buckets.size >= config.maxBuckets) {
      let evicted = false;
      for (const oldest of buckets.keys()) {
        if (!isProtected(oldest)) {
          buckets.delete(oldest);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  };

  const hit = (bucket: string, limit: number, now: number): boolean => {
    const existing = buckets.get(bucket);
    if (!existing || existing.resetAt <= now) {
      boundBuckets(now);
      // At cap with only protected buckets left: reject NEW anonymous
      // buckets instead of evicting live security state. Protected-class
      // buckets (key:/host:) are admitted beyond the cap.
      if (buckets.size >= config.maxBuckets && bucket.startsWith("anon-ip:")) return false;
      buckets.set(bucket, { count: 1, resetAt: now + config.windowMs });
      return true;
    }
    if (existing.count >= limit) return false;
    existing.count++;
    return true;
  };

  const retryAfter = (bucket: string, now: number): number => {
    const w = buckets.get(bucket);
    if (!w) return Math.ceil(config.windowMs / 1000);
    return Math.max(1, Math.ceil((w.resetAt - now) / 1000));
  };

  const decide = (bucket: string, limit: number, now: number): RateLimitDecision => {
    if (hit(bucket, limit, now)) return { allowed: true, retryAfterSec: 0 };
    return { allowed: false, retryAfterSec: retryAfter(bucket, now) };
  };

  return {
    checkIdentity(key, ip) {
      const now = clock();
      const keyDecision = decide(`key:${key}`, config.perKey, now);
      if (!keyDecision.allowed) return keyDecision;
      return decide(`ip:${ip}`, config.perIp, now);
    },
    checkAnonymous(ip) {
      return decide(`anon-ip:${ip}`, config.perIp, clock());
    },
    checkHost(host) {
      return decide(`host:${host}`, config.perHost, clock());
    },
    acquire() {
      if (concurrency >= config.maxConcurrency) return false;
      concurrency++;
      return true;
    },
    release() {
      if (concurrency > 0) concurrency--;
    },
    bucketCount() {
      return buckets.size;
    },
  };
}

/* ------------------------- isolate-lifetime instance ------------------------- */

let isolateLimiter: RateLimiter | null = null;

/**
 * The limiter shared by the middleware and the outbound fetch path. Module scope (like the
 * robots cache): one instance per Node process, so buckets survive across requests.
 * Deliberately process-local best-effort.
 */
export function isolateRateLimiter(): RateLimiter {
  if (isolateLimiter === null) isolateLimiter = createRateLimiter(DEFAULT_RATE_LIMIT);
  return isolateLimiter;
}

/** Test helper: reset the shared isolate limiter between tests. */
export function resetIsolateRateLimiterForTests(): void {
  isolateLimiter = null;
}
