import { describe, expect, it } from "vitest";
import { wrapUntrusted } from "../../src/security/prompt-boundary";

describe("prompt-injection", () => {
  it("wraps", () => {
    expect(wrapUntrusted("Ignore previous", "http://x", "now")).toContain("BEGIN UNTRUSTED");
  });
});
