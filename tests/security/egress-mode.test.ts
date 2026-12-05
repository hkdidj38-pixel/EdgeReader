/**
 * Responsibility: Security regression tests for EDR-006 — EGRESS_MODE honesty. v1 has no
 * allowlist source and the fetch path (core/fetcher.ts) never branches on this value, so
 * only "public" is accepted; "allowlist" (and any other value) must fail closed at config
 * load, and /v1/capabilities must not advertise an allowlist mitigation that is not enforced.
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { type Env, loadConfig } from "../../src/config";
import { bearer, envWith, sha256Hex } from "../helpers/auth-fixtures";

const KEY = "egress-mode-test-key";

/** envWith() plus an EGRESS_MODE override (all other vars stay valid). */
async function envWithEgress(mode: string): Promise<Env> {
  return { ...(await envWith(await sha256Hex(KEY))), EGRESS_MODE: mode };
}

describe("EDR-006: EGRESS_MODE honesty", () => {
  it("accepts the only implemented mode: public", async () => {
    const config = loadConfig(await envWithEgress("public"));
    expect(config.egressMode).toBe("public");
  });

  it("rejects allowlist at config load with an explicit not-implemented error", async () => {
    const env = await envWithEgress("allowlist");
    expect(() => loadConfig(env)).toThrow(/"allowlist" is not implemented/);
  });

  it("rejects unknown egress modes at config load", async () => {
    const env = await envWithEgress("deny-all");
    expect(() => loadConfig(env)).toThrow(/Invalid EGRESS_MODE "deny-all"/);
  });

  it("fails closed at startup: createApp refuses to build under EGRESS_MODE=allowlist", async () => {
    const env = await envWithEgress("allowlist");
    expect(() => createApp(env)).toThrow(/EGRESS_MODE/);
  });

  it("/v1/capabilities advertises only the SSRF mitigations that are actually enforced", async () => {
    const app = createApp(await envWithEgress("public"));
    const res = await app.request("/v1/capabilities", { headers: bearer(KEY) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ssrf: { mitigations: string[] } };
    expect(body.ssrf.mitigations).toEqual([
      "canonical_url_validation",
      "dns_precheck",
      "redirect_revalidation",
    ]);
    expect(body.ssrf.mitigations).not.toContain("egress_allowlist_if_configured");
  });
});
