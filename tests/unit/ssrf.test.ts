import { describe, expect, it } from "vitest";
import { type Resolver, ssrfCheck } from "../../src/security/ssrf";

function resolver(a4: string[], a6: string[], e4 = false, e6 = false): Resolver {
  return {
    resolve4: (_h, cb) => cb(e4 ? new Error("fail") : null, a4),
    resolve6: (_h, cb) => cb(e6 ? new Error("fail") : null, a6),
  };
}

describe("ssrf precheck", () => {
  it("allows public-only answers", async () => {
    const r = await ssrfCheck("example.com", resolver(["93.184.216.34"], []));
    expect(r.decision).toBe("allow");
  });

  it("denies private-only answers", async () => {
    const r = await ssrfCheck("example.com", resolver(["127.0.0.1"], []));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("PRIVATE_ADDRESS");
  });

  it("denies mixed answers", async () => {
    const r = await ssrfCheck("example.com", resolver(["93.184.216.34", "10.0.0.1"], []));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("MIXED_ANSWERS");
  });

  it("denies empty answers", async () => {
    const r = await ssrfCheck("example.com", resolver([], []));
    expect(r.reason).toBe("EMPTY_ANSWERS");
  });

  it("denies on DNS error", async () => {
    const r = await ssrfCheck("example.com", resolver([], [], true, true));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("DNS_ERROR");
  });

  it("denies on timeout", async () => {
    const hanging: Resolver = {
      resolve4: () => undefined,
      resolve6: () => undefined,
    };
    const r = await ssrfCheck("example.com", hanging, 0, 20);
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("TIMEOUT");
  });

  it("classifies IPv4-mapped IPv6 in answers as blocked", async () => {
    const r = await ssrfCheck("example.com", resolver(["::ffff:127.0.0.1"], []));
    expect(r.decision).toBe("deny");
  });
});
