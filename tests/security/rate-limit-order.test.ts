/**
 * Responsibility: Security regression tests for EDR-001 — rate limiting must run AFTER
 * authentication and be keyed on the authenticated principal: per-owner isolation, a separate
 * anonymous policy for unauthenticated requests, spoofable headers cannot change identity,
 * and 429 responses carry Retry-After without disclosing limits in the body. Offline.
 */
import { applyD1Migrations, env as workerEnv } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import m1 from "../../migrations/0001_initial.sql?raw";
import m2 from "../../migrations/0002_authorization_tokens.sql?raw";
import m3 from "../../migrations/0003_snapshot_content_html.sql?raw";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";
import { isolateRateLimiter, resetIsolateRateLimiterForTests } from "../../src/security/rate-limit";
import { sha256Hex } from "../helpers/auth-fixtures";

const KEY_A = "rate-limit-key-alpha";
const KEY_B = "rate-limit-key-beta";

function splitSql(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

beforeAll(async () => {
  const db = (workerEnv as unknown as { DB: D1Database }).DB;
  await applyD1Migrations(db, [
    { name: "0001_initial", queries: splitSql(m1) },
    { name: "0002_authorization_tokens", queries: splitSql(m2) },
    { name: "0003_snapshot_content_html", queries: splitSql(m3) },
  ]);
});

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Rate Limit Test</title></head>
<body><article><h1>Rate Limit Heading</h1><p>Enough body text to be selected as main content for the rate limit identity test.</p></article></body></html>`;

const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  if (url.pathname.endsWith("/robots.txt")) {
    return new Response("User-agent: *\nAllow: /\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }
  return new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
});

describe("EDR-001: authentication runs before per-owner rate limiting", () => {
  beforeEach(() => {
    resetIsolateRateLimiterForTests();
    vi.stubGlobal("fetch", mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Worker env (real D1) with both test keys configured. */
  async function appWithKeys() {
    const env: Env = {
      ...(workerEnv as unknown as Env),
      API_KEYS_HASHED: `${await sha256Hex(KEY_A)},${await sha256Hex(KEY_B)}`,
    };
    return createApp(env);
  }

  it("isolates two owners into separate rate-limit identities (61st request -> 429)", async () => {
    const app = await appWithKeys();
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 61; i++) {
      const res = await app.request("/v1/capabilities", {
        headers: { Authorization: `Bearer ${KEY_A}` },
      });
      if (res.status === 200) allowed++;
      else if (res.status === 429) limited++;
    }
    // With the buggy ordering/instance (EDR-001) no request is ever limited.
    expect(allowed).toBe(60);
    expect(limited).toBe(1);
    // A second owner is unaffected: separate identity.
    const resB = await app.request("/v1/capabilities", {
      headers: { Authorization: `Bearer ${KEY_B}` },
    });
    expect(resB.status).toBe(200);
  });

  it("429 carries Retry-After and no limit values in the body", async () => {
    const app = await appWithKeys();
    let last: Response | null = null;
    for (let i = 0; i < 61; i++) {
      last = await app.request("/v1/capabilities", {
        headers: { Authorization: `Bearer ${KEY_A}` },
      });
    }
    expect(last).not.toBeNull();
    // biome-ignore lint/style/noNonNullAssertion: asserted above
    const res = last!;
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get("retry-after");
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(res.headers.get("x-ratelimit-remaining")).toBe("0");
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
    // No limit values disclosed in the body.
    expect(body.error.message).not.toMatch(/\d+/);
  });

  it("global concurrency denials still include retry and rate-limit headers", async () => {
    const app = await appWithKeys();
    const acquire = vi.spyOn(isolateRateLimiter(), "acquire").mockReturnValue(false);
    try {
      const res = await app.request("/v1/capabilities", {
        headers: { Authorization: `Bearer ${KEY_A}` },
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("1");
      expect(res.headers.get("X-RateLimit-Remaining")).toBe("0");
      expect(res.headers.get("X-RateLimit-Reset")).toMatch(/^\d+$/);
      expect(await res.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    } finally {
      acquire.mockRestore();
    }
  });

  it("unauthenticated requests get a separate anonymous policy (121st -> 429, owner unaffected)", async () => {
    const app = await appWithKeys();
    let denied = 0;
    let throttled = 0;
    for (let i = 0; i < 121; i++) {
      const res = await app.request("/v1/capabilities", {
        headers: { "cf-connecting-ip": "203.0.113.7" },
      });
      if (res.status === 403) denied++;
      else if (res.status === 429) throttled++;
    }
    expect(denied).toBe(120);
    expect(throttled).toBe(1);
    // An authenticated owner is on a different policy and still works.
    const resA = await app.request("/v1/capabilities", {
      headers: { Authorization: `Bearer ${KEY_A}` },
    });
    expect(resA.status).toBe(200);
  });

  it("rotating x-forwarded-for cannot bypass the anonymous policy", async () => {
    const app = await appWithKeys();
    let throttled = 0;
    for (let i = 0; i < 121; i++) {
      const res = await app.request("/v1/capabilities", {
        headers: {
          "cf-connecting-ip": "203.0.113.8",
          "x-forwarded-for": `198.51.100.${i % 256}`,
        },
      });
      if (res.status === 429) throttled++;
    }
    // If the limiter keyed on the spoofable header, every request would get a fresh bucket.
    expect(throttled).toBe(1);
  });

  it("client-supplied identity headers cannot override the authenticated owner", async () => {
    const app = await appWithKeys();
    const res = await app.request("/v1/open", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY_A}`,
        "content-type": "application/json",
        "x-owner-hash": await sha256Hex(KEY_B),
        "x-principal-hash": await sha256Hex(KEY_B),
        "x-forwarded-for": "198.51.100.99",
      },
      body: JSON.stringify({ url: "https://93.184.216.34/page" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { snapshot: { owner_hash: string } };
    // Identity is derived ONLY from the presented key, never from client headers.
    expect(body.snapshot.owner_hash).toBe(await sha256Hex(KEY_A));
    expect(body.snapshot.owner_hash).not.toBe(await sha256Hex(KEY_B));
  });

  it("rate limits expire when the window passes", async () => {
    let now = Date.now();
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const app = await appWithKeys();
      for (let i = 0; i < 61; i++) {
        await app.request("/v1/capabilities", { headers: { Authorization: `Bearer ${KEY_A}` } });
      }
      const limited = await app.request("/v1/capabilities", {
        headers: { Authorization: `Bearer ${KEY_A}` },
      });
      expect(limited.status).toBe(429);
      now += 61_000;
      const after = await app.request("/v1/capabilities", {
        headers: { Authorization: `Bearer ${KEY_A}` },
      });
      expect(after.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });
});
