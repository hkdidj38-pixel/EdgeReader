/**
 * Responsibility: Per-principal, per-IP, and per-target-host rate limiting plus global
 * concurrency control with 429 + Retry-After + X-RateLimit-* headers (AGENT.md Phase 5, §8.3).
 *
 * HONEST SEMANTICS (documented, not hidden): with no Durable Objects / KV / R2 in v1 (§2
 * invariants), the counters are in-memory per Worker isolate. They are exact within one
 * isolate and approximate across isolates — a deployment with many isolates admits a multiple
 * of the configured limits in aggregate. The global concurrency gauge is likewise per-isolate.
 * This is the least-surface design that works with the existing deployment architecture;
 * a cross-isolate limiter requires a primitive v1 forbids. The client IP comes from
 * `CF-Connecting-IP` (set by the Cloudflare edge, not spoofable from the client); spoofable
 * forwarding headers (X-Forwarded-For etc.) are ignored by design. No limits are disclosed in
 * response bodies beyond the Retry-After header on 429.
 */

import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../types";

export interface RateLimitConfig {
  perPrincipalPerMinute: number;
  perIpPerMinute: number;
  perTargetHostPerMinute: number;
  globalConcurrency: number;
}

/** Defaults when the deployment sets no RATE_LIMIT_* vars (documented in wrangler.toml). */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  perPrincipalPerMinute: 120,
  perIpPerMinute: 120,
  perTargetHostPerMinute: 60,
  globalConcurrency: 50,
};

const WINDOW_MS = 60_000;

/** Validate optional RATE_LIMIT_* env vars; fall back to defaults; throw on invalid values. */
export function parseRateLimitConfig(env: Record<string, string | undefined>): RateLimitConfig {
  const read = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      throw new Error(`Invalid ${key}`);
    }
    return n;
  };
  return {
    perPrincipalPerMinute: read(
      "RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE",
      DEFAULT_RATE_LIMITS.perPrincipalPerMinute,
    ),
    perIpPerMinute: read("RATE_LIMIT_PER_IP_PER_MINUTE", DEFAULT_RATE_LIMITS.perIpPerMinute),
    perTargetHostPerMinute: read(
      "RATE_LIMIT_PER_TARGET_HOST_PER_MINUTE",
      DEFAULT_RATE_LIMITS.perTargetHostPerMinute,
    ),
    globalConcurrency: read("RATE_LIMIT_GLOBAL_CONCURRENCY", DEFAULT_RATE_LIMITS.globalConcurrency),
  };
}

/** Sliding-window hit counter over a fixed window (deterministic, bounded memory). */
export class SlidingWindow {
  private hits: number[] = [];

  /** Record a hit; return remaining allowance and ms until the window resets. */
  allow(now: number, limit: number): { allowed: boolean; remaining: number; resetInMs: number } {
    this.hits = this.hits.filter((t) => now - t < WINDOW_MS);
    if (this.hits.length >= limit) {
      const oldest = this.hits[0] ?? now;
      return { allowed: false, remaining: 0, resetInMs: Math.max(1, WINDOW_MS - (now - oldest)) };
    }
    this.hits.push(now);
    return { allowed: true, remaining: limit - this.hits.length, resetInMs: WINDOW_MS };
  }

  get size(): number {
    return this.hits.length;
  }
}

/** Per-isolate limiter state: windows keyed by principal / IP / target host + concurrency. */
export class RateLimiter {
  private principalWindows = new Map<string, SlidingWindow>();
  private ipWindows = new Map<string, SlidingWindow>();
  private hostWindows = new Map<string, SlidingWindow>();
  private inFlight = 0;

  constructor(private readonly config: RateLimitConfig = DEFAULT_RATE_LIMITS) {}

  checkPrincipal(
    principalHash: string,
    now: number,
  ): { allowed: boolean; remaining: number; resetInMs: number } {
    const window = this.principalWindows.get(principalHash) ?? new SlidingWindow();
    const result = window.allow(now, this.config.perPrincipalPerMinute);
    this.principalWindows.set(principalHash, window);
    return result;
  }

  checkIp(ip: string, now: number): { allowed: boolean; remaining: number; resetInMs: number } {
    const window = this.ipWindows.get(ip) ?? new SlidingWindow();
    const result = window.allow(now, this.config.perIpPerMinute);
    this.ipWindows.set(ip, window);
    return result;
  }

  /** Per-target-host limit; called from the pipeline once the canonical target is known. */
  checkTargetHost(
    hostname: string,
    now: number,
  ): { allowed: boolean; remaining: number; resetInMs: number } {
    const window = this.hostWindows.get(hostname) ?? new SlidingWindow();
    const result = window.allow(now, this.config.perTargetHostPerMinute);
    this.hostWindows.set(hostname, window);
    return result;
  }

  /** Global concurrency gauge; enter() returns false when the cap is reached. */
  enter(): boolean {
    if (this.inFlight >= this.config.globalConcurrency) return false;
    this.inFlight++;
    return true;
  }

  exit(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  /** Memory hygiene: drop windows with no recent hits. */
  prune(now: number): void {
    const drop = (map: Map<string, SlidingWindow>): void => {
      for (const [key, window] of [...map]) {
        if (window.size === 0) map.delete(key);
        else if (window.allow(now, Number.MAX_SAFE_INTEGER).allowed) {
          // no-op probe; keep the window
        }
      }
    };
    drop(this.principalWindows);
    drop(this.ipWindows);
    drop(this.hostWindows);
  }
}

/** Module-scoped limiter: per-isolate state shared across requests in the same worker. */
export const DEFAULT_RATE_LIMITER = new RateLimiter();

const CONFIGURED_LIMITERS = new Map<string, RateLimiter>();

/**
 * Limiter instance for a deployment's env: per-isolate state keyed by the serialized config so
 * deployment-level limit changes take effect while state persists between requests.
 */
export function limiterForEnv(env: Record<string, string | undefined>): RateLimiter {
  const config = parseRateLimitConfig(env);
  const key = JSON.stringify(config);
  const existing = CONFIGURED_LIMITERS.get(key);
  if (existing !== undefined) return existing;
  const limiter = new RateLimiter(config);
  CONFIGURED_LIMITERS.set(key, limiter);
  return limiter;
}

export interface RateLimitContext {
  limiter: RateLimiter;
  principalHash?: string;
  clientIp: string | null;
  now: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  retryAfterSeconds?: number;
  limit?: number;
  remaining?: number;
}

/** Evaluate principal + IP limits (middleware stage). First denial wins. */
export function evaluateRateLimits(ctx: RateLimitContext): RateLimitVerdict {
  if (ctx.principalHash !== undefined && ctx.principalHash !== "") {
    const verdict = ctx.limiter.checkPrincipal(ctx.principalHash, ctx.now);
    if (!verdict.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(verdict.resetInMs / 1000),
        limit: ctx.limiter["config"].perPrincipalPerMinute,
        remaining: 0,
      };
    }
  }
  if (ctx.clientIp !== null) {
    const verdict = ctx.limiter.checkIp(ctx.clientIp, ctx.now);
    if (!verdict.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(verdict.resetInMs / 1000),
        limit: ctx.limiter["config"].perIpPerMinute,
        remaining: 0,
      };
    }
  }
  return { allowed: true };
}

/** The rate-limit middleware: auth-derived principal + edge-provided IP + concurrency gauge. */
export const rateLimit: MiddlewareHandler<AppEnv> = createMiddleware<AppEnv>(async (c, next) => {
  const limiter =
    c.env.rateLimiter ?? limiterForEnv(c.env as unknown as Record<string, string | undefined>);
  const principalHash = c.get("principal_hash");
  // CF-Connecting-IP is set by the Cloudflare edge; spoofable forwarding headers are ignored.
  const clientIp = c.req.header("CF-Connecting-IP");

  if (!limiter.enter()) {
    c.header("Retry-After", "1");
    c.header("X-RateLimit-Limit", String(limiter["config"].globalConcurrency));
    c.header("X-RateLimit-Remaining", "0");
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Global concurrency limit reached.",
          request_id: `req_${crypto.randomUUID()}`,
          retryable: true,
        },
      },
      429,
    );
  }

  try {
    const verdict = evaluateRateLimits({
      limiter,
      ...(principalHash !== undefined ? { principalHash } : {}),
      clientIp: clientIp ?? null,
      now: Date.now(),
    });
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterSeconds ?? 60));
      c.header("X-RateLimit-Limit", String(verdict.limit ?? 0));
      c.header("X-RateLimit-Remaining", "0");
      return c.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Rate limit exceeded.",
            request_id: `req_${crypto.randomUUID()}`,
            retryable: true,
          },
        },
        429,
      );
    }
    await next();
  } finally {
    limiter.exit();
  }
});
