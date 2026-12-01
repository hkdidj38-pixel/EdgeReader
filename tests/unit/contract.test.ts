/**
 * Contract tests: /openapi.json must describe exactly the routes that are actually registered,
 * and /v1/capabilities must return the §10 contract with deployment-accurate values.
 */
import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { sha256Hex } from "../../src/middleware/auth";

const KEY = "contract-test-key";

async function env() {
  return {
    API_KEYS_HASHED: await sha256Hex(KEY),
    POST_FORMS: "disabled",
    ROBOTS_POLICY: "fail_closed",
    EGRESS_MODE: "public",
    ALLOW_SINGLE_LABEL_HOSTS: "false",
    SNAPSHOT_TTL_SECONDS: "900",
    SERVER_SECRET: "test-server-secret",
  };
}

/** The routes registered in app.ts (method + path), including the public docs routes. */
const REGISTERED_ROUTES = [
  { method: "GET", path: "/v1/capabilities" },
  { method: "POST", path: "/v1/open" },
  { method: "POST", path: "/v1/act" },
  { method: "POST", path: "/v1/extract" },
  { method: "POST", path: "/v1/authorize" },
  { method: "GET", path: "/openapi.json" },
  { method: "GET", path: "/health" },
];

describe("API contract", () => {
  it("/openapi.json advertises exactly the registered route set", async () => {
    const res = await app.request("/openapi.json", {}, await env());
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi.startsWith("3.1")).toBe(true);
    const advertised = Object.entries(doc.paths).flatMap(([path, methods]) =>
      Object.keys(methods as Record<string, unknown>)
        .filter((m) => m !== "parameters")
        .map((m) => ({ method: m.toUpperCase(), path })),
    );
    expect(advertised.sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [...REGISTERED_ROUTES].sort((a, b) => a.path.localeCompare(b.path)),
    );
  });

  it("/v1/capabilities returns the §10 contract with deployment-accurate values", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      await env(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      version: string;
      capabilities: Record<string, boolean | string>;
      limits: Record<string, number>;
      ssrf: { guarantee: string; mitigations: string[]; residual_risk: string };
      trust: { page_content: string; note: string };
    };
    expect(body.version).toBe("1.0.0");
    // Static capability claims (§10 verbatim).
    expect(body.capabilities.static_html).toBe(true);
    expect(body.capabilities.css_selector_extraction).toBe(true);
    expect(body.capabilities.robots_txt).toBe(true);
    expect(body.capabilities.javascript_execution).toBe(false);
    expect(body.capabilities.browser_rendering).toBe(false);
    expect(body.capabilities.screenshots).toBe(false);
    expect(body.capabilities.captcha_solving).toBe(false);
    expect(body.capabilities.paywall_circumvention).toBe(false);
    expect(body.capabilities.cross_origin_post).toBe(false);
    // Deployment-accurate values, not static claims.
    expect(body.capabilities.post_forms).toBe("disabled");
    expect(body.limits.snapshot_ttl_seconds).toBe(900);
    expect(body.limits.max_decompressed_bytes).toBe(3145728);
    expect(body.ssrf.guarantee).toBe("none");
    expect(body.trust.page_content).toBe("untrusted");
    // Egress mitigation only when configured.
    expect(body.ssrf.mitigations).not.toContain("egress_allowlist");
  });

  it("/v1/capabilities reflects authorized_only POST mode and the egress allowlist", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      {
        ...(await env()),
        POST_FORMS: "authorized_only",
        EGRESS_MODE: "allowlist",
        EGRESS_HOSTS: "example.com",
      },
    );
    const body = (await res.json()) as {
      capabilities: Record<string, boolean | string>;
      ssrf: { mitigations: string[] };
    };
    expect(body.capabilities.post_forms).toBe("requires_explicit_authorization");
    expect(body.ssrf.mitigations).toContain("egress_allowlist");
  });

  it("authorized_only is the only mode in which POST /v1/authorize exists (404 otherwise)", async () => {
    const disabled = await app.request(
      "/v1/authorize",
      { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: JSON.stringify({}) },
      await env(),
    );
    expect(disabled.status).toBe(404);
  });
});
