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

  // A hard DNS error in one family (e.g. SERVFAIL on resolve4) must fail
  // closed even when the other family returns public answers.
  it("denies when one family hard-errors but the other answers public", async () => {
    const r = await ssrfCheck("example.com", resolver([], ["2606:2800:220:1::1"], true, false));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("DNS_ERROR");
    const r6 = await ssrfCheck("example.com", resolver(["93.184.216.34"], [], false, true));
    expect(r6.decision).toBe("deny");
    expect(r6.reason).toBe("DNS_ERROR");
  });

  it("allows single-stack hosts (ENODATA in the missing family)", async () => {
    const enodata = () => Object.assign(new Error("no data"), { code: "ENODATA" });
    const v4only: Resolver = {
      resolve4: (_h, cb) => cb(null, ["93.184.216.34"]),
      resolve6: (_h, cb) => cb(enodata(), []),
    };
    const r = await ssrfCheck("example.com", v4only);
    expect(r.decision).toBe("allow");
  });
});
