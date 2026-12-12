/**
 * S3: shared destination policy + fetcher gate. The policy verdict is evaluated
 * before the initial request and before every redirect destination; denied or
 * indeterminate destinations receive zero page requests. Robots-mode retrieval
 * is exempt from the policy hook (non-recursive by design).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPage } from "../../src/core/fetcher";
import { createDestinationPolicy } from "../../src/security/destination-policy";
import { clearRobotsCache } from "../../src/security/robots";

const allowSsrf = async () => ({ decision: "allow" as const, reason: "test", resolved: [] });

function robotsFetchFn(body: string, status = 200): typeof fetch {
  return (async () =>
    new Response(body, { status, headers: { "content-type": "text/plain" } })) as typeof fetch;
}

beforeEach(() => {
  clearRobotsCache();
});

describe("destination-policy", () => {
  it("allows a permitted path", async () => {
    const policy = createDestinationPolicy(
      { robotsPolicy: "fail_closed" },
      { fetchFn: robotsFetchFn("User-agent: *\nDisallow: /private\n"), ssrfCheckFn: allowSsrf },
    );
    const verdict = await policy(new URL("https://93.184.216.34/public?x=1"), 0, "page");
    expect(verdict.allowed).toBe(true);
  });

  it("denies a robots-disallowed path with ROBOTS_DISALLOWED", async () => {
    const policy = createDestinationPolicy(
      { robotsPolicy: "fail_closed" },
      { fetchFn: robotsFetchFn("User-agent: *\nDisallow: /private\n"), ssrfCheckFn: allowSsrf },
    );
    const verdict = await policy(new URL("https://93.184.216.34/private?x=1"), 0, "page");
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe("ROBOTS_DISALLOWED");
  });

  it("fails closed (ROBOTS_UNREACHABLE) when robots.txt is a 5xx", async () => {
    const policy = createDestinationPolicy(
      { robotsPolicy: "fail_closed" },
      { fetchFn: robotsFetchFn("boom", 500), ssrfCheckFn: allowSsrf },
    );
    const verdict = await policy(new URL("https://93.184.216.34/public"), 0, "page");
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe("ROBOTS_UNREACHABLE");
  });

  it("honors fail_open_on_unreachable for a 5xx robots.txt", async () => {
    const policy = createDestinationPolicy(
      { robotsPolicy: "fail_open_on_unreachable" },
      { fetchFn: robotsFetchFn("boom", 500), ssrfCheckFn: allowSsrf },
    );
    const verdict = await policy(new URL("https://93.184.216.34/public"), 0, "page");
    expect(verdict.allowed).toBe(true);
  });

  it("allows when robots.txt is 404 (unavailable per RFC 9309)", async () => {
    const policy = createDestinationPolicy(
      { robotsPolicy: "fail_closed" },
      { fetchFn: robotsFetchFn("nope", 404), ssrfCheckFn: allowSsrf },
    );
    const verdict = await policy(new URL("https://93.184.216.34/public"), 0, "page");
    expect(verdict.allowed).toBe(true);
  });
});

describe("fetcher destination gate", () => {
  it("denied initial destination: zero page requests", async () => {
    const fetchFn = vi.fn(
      async () => new Response("<html>secret</html>", { headers: { "content-type": "text/html" } }),
    );
    const out = await fetchPage("https://93.184.216.34/private", {
      fetchFn: fetchFn as unknown as typeof fetch,
      ssrfCheckFn: allowSsrf,
      destinationPolicy: async () => ({
        allowed: false,
        code: "ROBOTS_DISALLOWED",
        reason: "ok",
      }),
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("ROBOTS_DISALLOWED");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("denied redirect destination: only the first page is requested", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://93.184.216.34/private" },
        }),
    );
    const out = await fetchPage("https://93.184.216.34/start", {
      fetchFn: fetchFn as unknown as typeof fetch,
      ssrfCheckFn: allowSsrf,
      destinationPolicy: async (url) =>
        url.pathname === "/private"
          ? { allowed: false, code: "ROBOTS_DISALLOWED" as const, reason: "ok" }
          : { allowed: true },
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("ROBOTS_DISALLOWED");
      expect(out.hopIndex).toBe(1);
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("robots mode is exempt from the policy hook", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain" } }),
    );
    const out = await fetchPage("https://93.184.216.34/robots.txt", {
      mode: "robots",
      fetchFn: fetchFn as unknown as typeof fetch,
      ssrfCheckFn: allowSsrf,
      destinationPolicy: async () => ({ allowed: false, code: "ROBOTS_DISALLOWED" }),
    });
    expect(out.ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("a throwing policy fails closed with zero page requests", async () => {
    const fetchFn = vi.fn(async () => new Response("<html>x</html>"));
    const out = await fetchPage("https://93.184.216.34/public", {
      fetchFn: fetchFn as unknown as typeof fetch,
      ssrfCheckFn: allowSsrf,
      destinationPolicy: async () => {
        throw new Error("boom");
      },
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe("INVALID_INPUT");
      expect(out.reason).toBe("policy-error");
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
