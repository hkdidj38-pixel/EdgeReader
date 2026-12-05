/**
 * Responsibility: Config parsing tests — EGRESS_MODE must accept only "public";
 * "allowlist" (EDR-006: advertised but never enforced by core/fetcher.ts) and any
 * other value are rejected at load with an explicit error.
 */
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config";

function baseEnv(): Record<string, string | undefined> {
  return {
    POST_FORMS: "disabled",
    ROBOTS_POLICY: "fail_closed",
    EGRESS_MODE: "public",
    ALLOW_SINGLE_LABEL_HOSTS: "false",
    SNAPSHOT_TTL_SECONDS: "900",
  };
}

describe("parseConfig EGRESS_MODE (EDR-006)", () => {
  it('accepts "public"', () => {
    const config = parseConfig(baseEnv());
    expect(config.egressMode).toBe("public");
  });

  it('rejects "allowlist" with an explicit not-implemented error (fail closed)', () => {
    const env = { ...baseEnv(), EGRESS_MODE: "allowlist" };
    expect(() => parseConfig(env)).toThrowError(/allowlist.*not implemented/s);
    expect(() => parseConfig(env)).toThrowError(/EDR-006/);
    expect(() => parseConfig(env)).toThrowError(/public/);
  });

  it("rejects unknown values", () => {
    for (const value of ["allowlists", "denyall", "PUBLIC"]) {
      expect(() => parseConfig({ ...baseEnv(), EGRESS_MODE: value })).toThrowError(
        "Invalid EGRESS_MODE",
      );
    }
  });

  it("rejects an empty value as a missing var (fail closed)", () => {
    expect(() => parseConfig({ ...baseEnv(), EGRESS_MODE: "" })).toThrowError(
      "Missing env var: EGRESS_MODE",
    );
  });
});

describe("parseConfig other vars unchanged", () => {
  it("still parses the full valid env", () => {
    const config = parseConfig(baseEnv());
    expect(config).toEqual({
      postForms: "disabled",
      robotsPolicy: "fail_closed",
      egressMode: "public",
      allowSingleLabelHosts: false,
      snapshotTtlSeconds: 900,
    });
  });

  it("still rejects invalid POST_FORMS / ROBOTS_POLICY / TTL", () => {
    expect(() => parseConfig({ ...baseEnv(), POST_FORMS: "always" })).toThrowError(
      "Invalid POST_FORMS",
    );
    expect(() => parseConfig({ ...baseEnv(), ROBOTS_POLICY: "maybe" })).toThrowError(
      "Invalid ROBOTS_POLICY",
    );
    expect(() => parseConfig({ ...baseEnv(), SNAPSHOT_TTL_SECONDS: "7200" })).toThrowError(
      "Invalid SNAPSHOT_TTL_SECONDS",
    );
  });
});
