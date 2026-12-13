import { describe, expect, it } from "vitest";
import {
  clearRobotsCache,
  extractCrawlDelay,
  fetchRobots,
  isPathAllowed,
  parseRobots,
  ROBOTS_MAX_CACHE_ENTRIES,
  robotsCacheSize,
  selectGroup,
} from "../../src/security/robots";

const allowSsrf = async () => ({ decision: "allow" as const, reason: "test", resolved: [] });

function robotsFetch(body: string, status = 200) {
  return async () => new Response(body, { status, headers: { "content-type": "text/plain" } });
}

describe("robots parser", () => {
  it("parses groups and rules", () => {
    const g = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/public\n");
    expect(g).toHaveLength(1);
    expect(g[0]?.disallow).toContain("/private");
    expect(g[0]?.allow).toContain("/private/public");
  });

  it("ignores comments and blank lines", () => {
    const g = parseRobots("# comment\n\nUser-agent: *\nAllow: /\n");
    expect(g[0]?.allow).toEqual(["/"]);
  });

  it("extracts crawl-delay", () => {
    expect(extractCrawlDelay("User-agent: *\nCrawl-delay: 5\n")).toBe(5);
  });
});

describe("robots matching", () => {
  it.each<[string, string, Array<[string, boolean]>]>([
    [
      "disallow blocks a path",
      "Disallow: /private\n",
      [
        ["/private/x", false],
        ["/public", true],
      ],
    ],
    [
      "longest match wins",
      "Disallow: /private\nAllow: /private/public\n",
      [["/private/public/x", true]],
    ],
    ["allow wins an equal-specificity tie", "Disallow: /x\nAllow: /x\n", [["/x", true]]],
    [
      "wildcards match",
      "Disallow: /*.php$\n",
      [
        ["/a/b.php", false],
        ["/a/b.php/x", true],
      ],
    ],
    [
      "end anchor is respected",
      "Disallow: /x$\n",
      [
        ["/x", false],
        ["/xy", true],
      ],
    ],
    ["empty disallow allows all", "Disallow:\n", [["/anything", true]]],
  ])("%s", (_name, rules, checks) => {
    const g = parseRobots(`User-agent: *\n${rules}`);
    for (const [path, expected] of checks) {
      expect(isPathAllowed(g, "EdgeReader", path).allowed).toBe(expected);
    }
  });

  it("selects the most specific user-agent group", () => {
    const g = parseRobots("User-agent: EdgeReader\nDisallow: /edge\n\nUser-agent: *\nAllow: /\n");
    const selected = selectGroup(g, "EdgeReader");
    expect(selected?.disallow).toContain("/edge");
    expect(isPathAllowed(g, "EdgeReader", "/edge/x").allowed).toBe(false);
  });
});

describe("robots fetch policy", () => {
  it("404 allows (unavailable)", async () => {
    clearRobotsCache();
    const r = await fetchRobots("http://example.com", {
      fetchFn: robotsFetch("", 404),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });
    expect(r.status).toBe("unavailable");
    expect(r.allowed).toBe(true);
  });

  it("cancels a robots 4xx body before applying success response checks", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const r = await fetchRobots("http://example.com", {
      fetchFn: async () =>
        new Response(body, {
          status: 404,
          headers: { "content-type": "application/octet-stream", "content-length": "614400" },
        }),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });
    expect(r).toMatchObject({ status: "unavailable", allowed: true });
    expect(cancelled).toBe(true);
  });

  it("5xx fails closed", async () => {
    const r = await fetchRobots("http://example.com", {
      fetchFn: robotsFetch("err", 503),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });
    expect(r.allowed).toBe(false);
    expect(r.status).toBe("unreachable");
  });

  it("5xx fails open when configured", async () => {
    const r = await fetchRobots("http://example.com", {
      fetchFn: robotsFetch("err", 500),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      config: { robotsPolicy: "fail_open_on_unreachable" },
      useCache: false,
    });
    expect(r.allowed).toBe(true);
  });

  it("network failure fails closed", async () => {
    const r = await fetchRobots("http://example.com", {
      fetchFn: async () => {
        throw new Error("net");
      },
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });
    expect(r.allowed).toBe(false);
  });

  it("200 with disallow-all denies", async () => {
    clearRobotsCache();
    const r = await fetchRobots("http://example.com", {
      fetchFn: robotsFetch("User-agent: *\nDisallow: /\n"),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      path: "/x",
      useCache: false,
    });
    expect(r.allowed).toBe(false);
    expect(r.status).toBe("ok");
  });

  it("caches per origin", async () => {
    clearRobotsCache();
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return new Response("User-agent: *\nAllow: /\n", { status: 200 });
    };
    await fetchRobots("http://cache.example", {
      fetchFn,
      fetchOptions: { ssrfCheckFn: allowSsrf },
    });
    await fetchRobots("http://cache.example", {
      fetchFn,
      fetchOptions: { ssrfCheckFn: allowSsrf },
    });
    expect(calls).toBe(1);
    clearRobotsCache();
  });

  // F10: robots transfer is capped at the fetcher (500 KiB decompressed),
  // not sampled after a page-profile download; oversize fails closed.
  it("oversized robots body fails closed at the fetcher cap", async () => {
    const big = `User-agent: *\nDisallow: /\n#${"x".repeat(600 * 1024)}`;
    const r = await fetchRobots("http://big.example", {
      fetchFn: robotsFetch(big),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });
    expect(r.allowed).toBe(false);
    expect(r.status).toBe("unreachable");
  });

  // F10: a tighter caller profile (Actor 1 MiB, threaded via
  // destination-policy) bounds robots too — it can only tighten the cap.
  it("caller profile limits tighten the robots cap", async () => {
    const body = `User-agent: *\nAllow: /\n#${"x".repeat(4096)}`;
    const denied = await fetchRobots("http://tight.example", {
      fetchFn: robotsFetch(body),
      fetchOptions: { ssrfCheckFn: allowSsrf, limits: { maxDecompressedBytes: 1024 } },
      useCache: false,
    });
    expect(denied.allowed).toBe(false);
    const allowed = await fetchRobots("http://tight.example", {
      fetchFn: robotsFetch(body),
      fetchOptions: { ssrfCheckFn: allowSsrf },
      useCache: false,
    });
    expect(allowed.allowed).toBe(true);
  });

  // Duplicate groups at equal specificity merge their rules (RFC 9309):
  // keeping only first/last silently dropped earlier Disallow rules.
  it("merges duplicate wildcard groups", () => {
    const g = parseRobots("User-agent: *\nDisallow: /first\n\nUser-agent: *\nDisallow: /second\n");
    expect(isPathAllowed(g, "EdgeReader", "/first").allowed).toBe(false);
    expect(isPathAllowed(g, "EdgeReader", "/second").allowed).toBe(false);
    expect(isPathAllowed(g, "EdgeReader", "/third").allowed).toBe(true);
  });

  it("merges duplicate specific-agent groups", () => {
    const g = parseRobots(
      "User-agent: EdgeReader\nDisallow: /a\n\nUser-agent: EdgeReader\nDisallow: /b\n\nUser-agent: *\nAllow: /\n",
    );
    expect(isPathAllowed(g, "EdgeReader", "/a").allowed).toBe(false);
    expect(isPathAllowed(g, "EdgeReader", "/b").allowed).toBe(false);
  });

  // F10: cache is hard-bounded; inserting past the bound evicts oldest-first.
  it("cache never exceeds ROBOTS_MAX_CACHE_ENTRIES", async () => {
    clearRobotsCache();
    const fetchFn = robotsFetch("", 404);
    for (let i = 0; i < ROBOTS_MAX_CACHE_ENTRIES + 25; i++) {
      await fetchRobots(`http://h${i}.example`, {
        fetchFn,
        fetchOptions: { ssrfCheckFn: allowSsrf },
      });
    }
    expect(robotsCacheSize()).toBeLessThanOrEqual(ROBOTS_MAX_CACHE_ENTRIES);
    clearRobotsCache();
  });
});
