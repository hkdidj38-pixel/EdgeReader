/**
 * Cross-language destination-policy conformance (S5.2): the canonical vector
 * matrix is shared with the Rust bridge classifier (apify/browser). Any edit
 * to blocked ranges in either implementation must keep this matrix green in
 * both test suites (CI runs both).
 */
import { describe, expect, it } from "vitest";
import vectors from "../../docs/security/ip-classification-vectors.json";
import { classifyAddress } from "../../src/core/url-policy";

describe("IP classification conformance vectors", () => {
  it("classifyAddress matches every canonical vector", () => {
    expect(vectors.cases.length).toBeGreaterThan(80);
    for (const c of vectors.cases) {
      expect(classifyAddress(c.ip), `${c.ip} blocked=${c.blocked}`).toBe(
        c.blocked ? "blocked" : "public",
      );
    }
  });
});
