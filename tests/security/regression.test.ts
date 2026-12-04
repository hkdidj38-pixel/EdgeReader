/**
 * Responsibility: Security regression tests for P0/P1 audit findings.
 * Verifies IPv6 CIDR completeness and robots.txt cross-authority redirect handling.
 * Offline, no live network calls.
 */
import { describe, expect, it, vi } from "vitest";
import { fetchPage } from "../../src/core/fetcher";
import { canonicalize, classifyAddress } from "../../src/core/url-policy";
import { fetchRobots } from "../../src/security/robots";
import type { Resolver } from "../../src/security/ssrf";
import { ssrfCheck } from "../../src/security/ssrf";

describe("Security regression: IPv6 CIDR completeness", () => {
  const ipv6BlockedCases = [
    // IPv4-mapped IPv6
    "::ffff:0:0/96", // CIDR
    "::ffff:127.0.0.1", // embedded loopback
    "::ffff:10.0.0.1", // embedded private
    "::ffff:192.168.1.1", // embedded private
    // NAT64
    "64:ff9b::1", // 64:ff9b::/96
    "64:ff9b:1::1", // 64:ff9b:1::/48
    "64:ff9b::192.0.2.1", // embedded public (should be blocked by prefix)
    // Discard prefix
    "100::1",
    "100::ffff:ffff",
    // Benchmarking
    "2001:2::1",
    // Documentation (already blocked by 2001:db8::/32)
    "2001:db8::1",
    // Teredo (already blocked by 2001::/32)
    "2001::1",
    // 6to4
    "2002::1",
    // Unique local
    "fc00::1",
    "fd12::1",
    // Link-local
    "fe80::1",
    // Multicast
    "ff02::1",
    // Loopback / unspecified
    "::1",
    "::",
  ];

  for (const ip of ipv6BlockedCases) {
    it(`blocks IPv6 ${ip} via classifyAddress`, () => {
      expect(classifyAddress(ip)).toBe("blocked");
    });

    it(`blocks IPv6 ${ip} via canonicalize`, () => {
      const result = canonicalize(`http://[${ip.replace(/\/.*$/, "")}]/`);
      expect(result.error).not.toBeNull();
      expect(result.error?.code).toBe("INVALID_INPUT");
    });
  }

  it("allows public IPv6 addresses", () => {
    const publicIPs = ["2606:2800:220:1::1", "2001:4860:4860::8888", "2a00:1450:4001:800::200e"];
    for (const ip of publicIPs) {
      expect(classifyAddress(ip)).toBe("public");
      const result = canonicalize(`http://[${ip}]/`);
      expect(result.error).toBeNull();
    }
  });
});

describe("Security regression: SSRF DNS precheck with IPv6 answers", () => {
  function resolver(a4: string[], a6: string[]): Resolver {
    return {
      resolve4: (_h: string, cb: (e: Error | null, a: string[]) => void) => cb(null, a4),
      resolve6: (_h: string, cb: (e: Error | null, a: string[]) => void) => cb(null, a6),
    };
  }

  it("denies IPv4-mapped IPv6 in answers (::ffff:127.0.0.1)", async () => {
    const r = await ssrfCheck("rebind.example", resolver([], ["::ffff:127.0.0.1"]));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("PRIVATE_ADDRESS");
  });

  it("denies NAT64 prefix in answers (64:ff9b::1)", async () => {
    const r = await ssrfCheck("rebind.example", resolver([], ["64:ff9b::1"]));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("PRIVATE_ADDRESS");
  });

  it("denies NAT64 embedded prefix in answers (64:ff9b:1::1)", async () => {
    const r = await ssrfCheck("rebind.example", resolver([], ["64:ff9b:1::1"]));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("PRIVATE_ADDRESS");
  });

  it("denies 100::/64 discard prefix in answers", async () => {
    const r = await ssrfCheck("rebind.example", resolver([], ["100::1"]));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("PRIVATE_ADDRESS");
  });

  it("denies 2001:2::/48 benchmarking in answers", async () => {
    const r = await ssrfCheck("rebind.example", resolver([], ["2001:2::1"]));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("PRIVATE_ADDRESS");
  });

  it("denies mixed IPv4 public + IPv6 private answers", async () => {
    const r = await ssrfCheck("rebind.example", resolver(["93.184.216.34"], ["::ffff:127.0.0.1"]));
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("MIXED_ANSWERS");
  });
});

describe("Security regression: robots.txt cross-authority redirect handling", () => {
  const allowSsrf = async () => ({ decision: "allow" as const, reason: "test", resolved: [] });

  it("rejects cross-authority redirect for robots.txt (fails closed)", async () => {
    // First response: 302 redirect to different authority
    // Second response: robots.txt from different authority
    let callCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      callCount++;
      new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (callCount === 1) {
        // Redirect from example.com to evil.com
        return new Response("", {
          status: 302,
          headers: { location: "https://evil.com/robots.txt" },
        });
      }
      // evil.com's robots.txt
      return new Response("User-agent: *\nAllow: /\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    });

    const r = await fetchRobots("https://example.com", {
      fetchFn,
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });

    // Should fail closed - cross-authority redirect not followed
    expect(r.allowed).toBe(false);
    expect(r.status).toBe("unreachable");
  });

  it("allows same-authority redirect for robots.txt", async () => {
    let callCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      callCount++;
      new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (callCount === 1) {
        // Redirect within same authority
        return new Response("", {
          status: 302,
          headers: { location: "https://example.com/robots.txt.real" },
        });
      }
      // Same authority robots.txt
      return new Response("User-agent: *\nAllow: /\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    });

    const r = await fetchRobots("https://example.com", {
      fetchFn,
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });

    // Should succeed - same authority redirect followed
    expect(r.allowed).toBe(true);
    expect(r.status).toBe("ok");
  });

  it("rejects redirect to metadata endpoint", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response("", {
          status: 302,
          headers: { location: "http://169.254.169.254/robots.txt" },
        }),
    );

    const r = await fetchRobots("https://example.com", {
      fetchFn,
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });

    expect(r.allowed).toBe(false);
    expect(r.status).toBe("unreachable");
  });

  it("rejects redirect to private IP literal", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response("", { status: 302, headers: { location: "http://10.0.0.1/robots.txt" } }),
    );

    const r = await fetchRobots("https://example.com", {
      fetchFn,
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });

    expect(r.allowed).toBe(false);
    expect(r.status).toBe("unreachable");
  });
});

describe("Security regression: fetchPage redirect authority validation", () => {
  const allowSsrf = async () => ({ decision: "allow" as const, reason: "test", resolved: [] });

  it("fetcher onRedirect callback rejects cross-authority redirect", async () => {
    let redirectCalled = false;
    const onRedirect = vi.fn((currentUrl: string, location: string) => {
      redirectCalled = true;
      try {
        return new URL(location, currentUrl).origin === new URL(currentUrl).origin;
      } catch {
        return false;
      }
    });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input : input.url,
      );
      if (url.pathname === "/start") {
        return new Response("", {
          status: 302,
          headers: { location: "https://evil.com/page" },
        });
      }
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const r = await fetchPage("https://example.com/start", {
      fetchFn,
      ssrfCheckFn: allowSsrf,
      onRedirect,
    });

    expect(redirectCalled).toBe(true);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("UPSTREAM_FAILURE");
      expect(r.reason).toBe("cross-authority-redirect");
    }
  });

  it("fetcher onRedirect callback allows same-authority redirect", async () => {
    let redirectCalled = false;
    const onRedirect = vi.fn((currentUrl: string, location: string) => {
      redirectCalled = true;
      try {
        return new URL(location, currentUrl).origin === new URL(currentUrl).origin;
      } catch {
        return false;
      }
    });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input : input.url,
      );
      if (url.pathname === "/start") {
        return new Response("", {
          status: 302,
          headers: { location: "https://example.com/page" },
        });
      }
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const r = await fetchPage("https://example.com/start", {
      fetchFn,
      ssrfCheckFn: allowSsrf,
      onRedirect,
    });

    expect(redirectCalled).toBe(true);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.body).toContain("ok");
  });
});
