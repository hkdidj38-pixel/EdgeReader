/**
 * Responsibility: EDR-006 security regression — the worker must not advertise or
 * operate under an unenforced egress allowlist. Verifies (1) /v1/capabilities no
 * longer lists "egress_allowlist_if_configured" and lists only enforced SSRF
 * mitigations, and (2) an EGRESS_MODE=allowlist deployment fails closed at app
 * construction with an explicit error instead of silently running public egress.
 */

import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";
import { SELF } from "../helpers/node-harness";

const AUTH = { authorization: "Bearer test-api-key" };

function envWithEgress(egressMode: string): Env {
  const env: Record<string, string | undefined> = {
    API_KEYS_HASHED: "4c806362b613f7496abf284146efd31da90e4b16169fe001841ca17290f427c4",
    SERVER_SECRET: "test-server-secret",
    POST_FORMS: "disabled",
    ROBOTS_POLICY: "fail_closed",
    EGRESS_MODE: egressMode,
    ALLOW_SINGLE_LABEL_HOSTS: "false",
    SNAPSHOT_TTL_SECONDS: "900",
  };
  return env as unknown as Env;
}

describe("EDR-006: honest EGRESS_MODE", () => {
  it("/v1/capabilities advertises only enforced SSRF mitigations", async () => {
    const res = await SELF.fetch("https://edge-reader.test/v1/capabilities", {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ssrf: { mitigations: string[]; guarantee: string };
    };
    expect(body.ssrf.mitigations).toEqual([
      "canonical_url_validation",
      "dns_precheck",
      "redirect_revalidation",
      "redirect_destination_robots_enforcement",
    ]);
    expect(body.ssrf.mitigations).not.toContain("egress_allowlist_if_configured");
    expect(body.ssrf.guarantee).toBe("none");
  });

  it("EGRESS_MODE=allowlist fails closed at app construction with an explicit error", () => {
    expect(() => createApp(envWithEgress("allowlist"))).toThrowError(/EDR-006/);
    expect(() => createApp(envWithEgress("allowlist"))).toThrowError(/not implemented/s);
  });

  it("EGRESS_MODE=public still serves /v1/capabilities", async () => {
    const app = createApp(envWithEgress("public"));
    const res = await app.request("/v1/capabilities", { headers: AUTH });
    expect(res.status).toBe(200);
  });
});
