/**
 * Unit tests for security/rate-limit.ts: sliding-window semantics, principal/IP/host limits,
 * global concurrency, config parsing with defaults, and the honest per-isolate documentation.
 * The middleware integration (429 + Retry-After + X-RateLimit-*) is covered via the real app.
 */
import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { sha256Hex } from "../../src/middleware/auth";
import {
  DEFAULT_RATE_LIMITER,
  limiterForEnv,
  parseRateLimitConfig,
  RateLimiter,
  SlidingWindow,
} from "../../src/security/rate-limit";

const KEY = "rate-limit-key";

describe("sliding window", () => {
  it("allows up to the limit within the window, then denies with reset time", () => {
    const window = new SlidingWindow();
    const start = 1_000_000;
    for (let i = 0; i < 3; i++) {
      const r = window.allow(start + i, 3);
      expect(r.allowed).toBe(true);
    }
    const denied = window.allow(start + 3, 3);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.resetInMs).toBeGreaterThan(0);
    // After the window slides past, hits are allowed again.
    const later = window.allow(start + 61_000, 3);
    expect(later.allowed).toBe(true);
  });
});

describe("RateLimiter", () => {
  it("enforces per-principal limits independently of other principals", () => {
    const limiter = new RateLimiter({
      perPrincipalPerMinute: 2,
      perIpPerMinute: 1000,
      perTargetHostPerMinute: 1000,
      globalConcurrency: 100,
    });
    const now = 5_000_000;
    expect(limiter.checkPrincipal("a", now).allowed).toBe(true);
    expect(limiter.checkPrincipal("a", now).allowed).toBe(true);
    expect(limiter.checkPrincipal("a", now).allowed).toBe(false);
    expect(limiter.checkPrincipal("b", now).allowed).toBe(true);
  });

  it("enforces per-target-host limits (called from the pipeline)", () => {
    const limiter = new RateLimiter({
      perPrincipalPerMinute: 1000,
      perIpPerMinute: 1000,
      perTargetHostPerMinute: 1,
      globalConcurrency: 100,
    });
    const now = 7_000_000;
    expect(limiter.checkTargetHost("example.com", now).allowed).toBe(true);
    expect(limiter.checkTargetHost("example.com", now).allowed).toBe(false);
    expect(limiter.checkTargetHost("other.com", now).allowed).toBe(true);
  });

  it("global concurrency gauge blocks entry beyond the cap and releases on exit", () => {
    const limiter = new RateLimiter({
      perPrincipalPerMinute: 1000,
      perIpPerMinute: 1000,
      perTargetHostPerMinute: 1000,
      globalConcurrency: 2,
    });
    expect(limiter.enter()).toBe(true);
    expect(limiter.enter()).toBe(true);
    expect(limiter.enter()).toBe(false);
    limiter.exit();
    expect(limiter.enter()).toBe(true);
  });
});

describe("config parsing", () => {
  it("defaults when vars are absent", () => {
    const c = parseRateLimitConfig({});
    expect(c.perPrincipalPerMinute).toBe(120);
    expect(c.globalConcurrency).toBe(50);
  });

  it("accepts deployment overrides and rejects invalid values", () => {
    const c = parseRateLimitConfig({ RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE: "5" });
    expect(c.perPrincipalPerMinute).toBe(5);
    expect(() => parseRateLimitConfig({ RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE: "0" })).toThrow();
    expect(() => parseRateLimitConfig({ RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE: "abc" })).toThrow();
  });

  it("limiterForEnv reuses instances per config and swaps on config change", () => {
    const a = limiterForEnv({ RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE: "10" });
    const b = limiterForEnv({ RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE: "10" });
    const c = limiterForEnv({ RATE_LIMIT_PER_PRINCIPAL_PER_MINUTE: "20" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(DEFAULT_RATE_LIMITER);
  });
});

describe("middleware integration (real app)", () => {
  it("429 RATE_LIMITED with Retry-After + X-RateLimit-* headers when the principal limit is hit", async () => {
    const limiter = new RateLimiter({
      perPrincipalPerMinute: 1,
      perIpPerMinute: 1000,
      perTargetHostPerMinute: 1000,
      globalConcurrency: 100,
    });
    const env = {
      API_KEYS_HASHED: await sha256Hex(KEY),
      POST_FORMS: "disabled",
      ROBOTS_POLICY: "fail_closed",
      EGRESS_MODE: "public",
      ALLOW_SINGLE_LABEL_HOSTS: "false",
      SNAPSHOT_TTL_SECONDS: "900",
      SERVER_SECRET: "test-server-secret",
      rateLimiter: limiter,
    };
    const headers = { Authorization: `Bearer ${KEY}` };
    const first = await app.request("/v1/capabilities", { headers }, env);
    expect(first.status).toBe(200);
    const second = await app.request("/v1/capabilities", { headers }, env);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).not.toBeNull();
    expect(second.headers.get("x-ratelimit-limit")).toBe("1");
    expect(second.headers.get("x-ratelimit-remaining")).toBe("0");
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
  });

  it("the 429 body does not disclose internal counters beyond the headers", async () => {
    const limiter = new RateLimiter({
      perPrincipalPerMinute: 1,
      perIpPerMinute: 1000,
      perTargetHostPerMinute: 1000,
      globalConcurrency: 100,
    });
    const env = {
      API_KEYS_HASHED: await sha256Hex(KEY),
      POST_FORMS: "disabled",
      ROBOTS_POLICY: "fail_closed",
      EGRESS_MODE: "public",
      ALLOW_SINGLE_LABEL_HOSTS: "false",
      SNAPSHOT_TTL_SECONDS: "900",
      SERVER_SECRET: "test-server-secret",
      rateLimiter: limiter,
    };
    const headers = { Authorization: `Bearer ${KEY}` };
    await app.request("/v1/capabilities", { headers }, env);
    const second = await app.request("/v1/capabilities", { headers }, env);
    const text = await second.text();
    expect(text).not.toContain("isolate");
    expect(text).not.toContain("window");
  });
});
