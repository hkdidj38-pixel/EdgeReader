/**
 * Responsibility: Per-API-key, per-IP, per-target-host fixed-window limiter plus a global
 * concurrency cap. Best-effort within a single Worker isolate (no Durable Objects in v1).
 * Rejections map to 429 with Retry-After; no limit values are disclosed in the body.
 */

export interface RateLimitConfig {
  perKey: number;
  perIp: number;
  perHost: number;
  windowMs: number;
  maxConcurrency: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  perKey: 60,
  perIp: 120,
  perHost: 60,
  windowMs: 60_000,
  maxConcurrency: 32,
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
  check(key: string, ip: string, host: string): RateLimitDecision;
  acquire(): boolean;
  release(): void;
}

export function createRateLimiter(config: RateLimitConfig = DEFAULT_RATE_LIMIT): RateLimiter {
  const buckets = new Map<string, Window>();
  let concurrency = 0;

  const hit = (bucket: string, limit: number, now: number): boolean => {
    const existing = buckets.get(bucket);
    if (!existing || existing.resetAt <= now) {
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

  return {
    check(key, ip, host) {
      const now = Date.now();
      const checks: Array<[string, number]> = [
        [`key:${key}`, config.perKey],
        [`ip:${ip}`, config.perIp],
        [`host:${host}`, config.perHost],
      ];
      for (const [bucket, limit] of checks) {
        if (!hit(bucket, limit, now)) {
          return { allowed: false, retryAfterSec: retryAfter(bucket, now) };
        }
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    acquire() {
      if (concurrency >= config.maxConcurrency) return false;
      concurrency++;
      return true;
    },
    release() {
      if (concurrency > 0) concurrency--;
    },
  };
}
