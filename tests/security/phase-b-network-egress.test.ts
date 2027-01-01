/**
 * Phase B — Independent network egress enforcement tests.
 *
 * App-level mediation tests below are real assertions. OS-level network
 * namespace and firewall enforcement are NOT implemented, so those checks are
 * recorded as BLOCKED skips rather than unconditional passes.
 */
import { describe, expect, it } from "vitest";
import { classifyAddress } from "../../src/core/url-policy";
import { ssrfCheck } from "../../src/security/ssrf";

describe("Phase B: app-level network mediation", () => {
  it("classifies private IPv4 addresses as blocked", () => {
    const privateAddrs = [
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.255.255",
      "127.0.0.1",
      "127.255.255.255",
      "169.254.0.1",
      "169.254.255.255",
      "0.0.0.0",
      "255.255.255.255",
      "224.0.0.1",
      "240.0.0.1",
    ];
    for (const addr of privateAddrs) {
      expect(classifyAddress(addr)).toBe("blocked");
    }
  });

  it("classifies public IPv4 addresses as allowed", () => {
    const publicAddrs = ["93.184.216.34", "1.1.1.1", "8.8.8.8"];
    for (const addr of publicAddrs) {
      expect(classifyAddress(addr)).toBe("public");
    }
  });

  it("classifies IPv6 link-local as blocked", () => {
    const linkLocalAddrs = ["fe80::1", "ff02::1"];
    for (const addr of linkLocalAddrs) {
      expect(classifyAddress(addr)).toBe("blocked");
    }
  });

  it("classifies IPv6 loopback as blocked", () => {
    expect(classifyAddress("::1")).toBe("blocked");
  });

  it("classifies IPv6 unique local as blocked", () => {
    expect(classifyAddress("fc00::1")).toBe("blocked");
    expect(classifyAddress("fd00::1")).toBe("blocked");
  });

  it("classifies public IPv6 as allowed", () => {
    expect(classifyAddress("2606:2800:220:1::1")).toBe("public");
  });

  it("denies direct connections to private IPs via SSRF precheck", async () => {
    const privateAddrs = ["10.0.0.1", "172.16.0.1", "192.168.0.1", "127.0.0.1"];
    for (const addr of privateAddrs) {
      const r = await ssrfCheck("evil.example", {
        resolve4: (_h, cb) => cb(null, [addr]),
        resolve6: (_h, cb) => cb(null, []),
      });
      expect(r.decision).toBe("deny");
      expect(r.reason).toBe("PRIVATE_ADDRESS");
    }
  });

  it("denies mixed public/private DNS answers via SSRF precheck", async () => {
    const r = await ssrfCheck("rebind.example", {
      resolve4: (_h, cb) => cb(null, ["93.184.216.34", "10.0.0.1"]),
      resolve6: (_h, cb) => cb(null, []),
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("MIXED_ANSWERS");
  });

  it("denies mixed public/private IPv6 DNS answers via SSRF precheck", async () => {
    const r = await ssrfCheck("rebind.example", {
      resolve4: (_h, cb) => cb(null, []),
      resolve6: (_h, cb) => cb(null, ["2606:2800:220:1::1", "fe80::1"]),
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("MIXED_ANSWERS");
  });

  it("allows public-only DNS answers via SSRF precheck", async () => {
    const r = await ssrfCheck("example.com", {
      resolve4: (_h, cb) => cb(null, ["93.184.216.34"]),
      resolve6: (_h, cb) => cb(null, ["2606:2800:220:1::1"]),
    });
    expect(r.decision).toBe("allow");
  });
});

describe("Phase B: OS-level network egress (BLOCKED — not implemented)", () => {
  it.skip("BLOCKED: network namespace isolation (CLONE_NEWNET) for the bridge is not implemented", () => {});
  it.skip("BLOCKED: iptables/nftables egress filter for the bridge namespace is not implemented", () => {});
});
