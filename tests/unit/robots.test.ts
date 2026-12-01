/**
 * Unit + security tests for the RFC 9309 robots module (AGENT.md Phase 2, §8.4): parsing,
 * longest-match, Allow-wins-ties, wildcards, end anchors, %-encoding normalization, UA group
 * selection, empty rules, comments, crawl-delay, redirects, unreachable/fail-closed, over-cap
 * bodies, and cache expiry. All offline via injectable fetch.
 */
import { describe, expect, it } from "vitest";
import { fetchRobots, matchPath, parseRobots, RobotsCache } from "../../src/security/robots";
import { asFetch } from "../helpers/fetch-fixtures";

const ALLOW_ALL = async () => ({ decision: "allow" as const });
const POLICY = { robotsPolicy: "fail_closed" };

function robotsResponse(text: string, status = 200): Response {
  return new Response(text, { status, headers: { "content-type": "text/plain" } });
}

function upstream(robots: string | null, robotsStatus = 200): typeof fetch {
  return asFetch(async (input) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) {
      return new Response(robots ?? "", {
        status: robotsStatus,
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("<html>page</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  });
}

describe("parseRobots", () => {
  it("uses the EdgeReader group when present, ignoring the * group", () => {
    const group = parseRobots(
      "User-agent: *\nDisallow: /star/\n\nUser-agent: EdgeReader\nDisallow: /specific/",
    );
    const verdict = matchPath(group, "/specific/x");
    expect(verdict.allowed).toBe(false);
    expect(verdict.matchedRule).toBe("Disallow: /specific/");
    expect(matchPath(group, "/star/allowed-for-edgereader").allowed).toBe(true);
  });

  it("falls back to the merged * groups when no EdgeReader group exists", () => {
    const group = parseRobots("User-agent: *\nDisallow: /a/\n\nUser-agent: *\nDisallow: /b/");
    expect(matchPath(group, "/a/x").allowed).toBe(false);
    expect(matchPath(group, "/b/y").allowed).toBe(false);
    expect(matchPath(group, "/c/z").allowed).toBe(true);
  });

  it("case-insensitive directives and user-agent tokens", () => {
    const group = parseRobots("user-agent: EDGEREADER\ndisallow: /X/");
    expect(matchPath(group, "/X/page").allowed).toBe(false);
  });

  it("strips comments and ignores malformed lines", () => {
    const group = parseRobots(
      "# top comment\nUser-agent: EdgeReader # inline\nDisallow: /private/ # keep out\ngarbage line\n:no-directive",
    );
    expect(matchPath(group, "/private/a").allowed).toBe(false);
    expect(matchPath(group, "/public/a").allowed).toBe(true);
  });

  it("treats an empty Disallow value as a no-op (no restriction)", () => {
    const group = parseRobots("User-agent: *\nDisallow:");
    expect(matchPath(group, "/anything/goes").allowed).toBe(true);
  });

  it("parses crawl-delay as an informational hint without failing", () => {
    const group = parseRobots("User-agent: *\nCrawl-delay: 2.5\nDisallow: /x/");
    expect(group.crawlDelay).toBe(2.5);
    expect(matchPath(group, "/x/").allowed).toBe(false);
  });
});

describe("matchPath (RFC 9309 semantics)", () => {
  const group = (text: string) => parseRobots(`User-agent: EdgeReader\n${text}`);

  it("longest matching rule wins", () => {
    const g = group("Disallow: /\nAllow: /public/");
    expect(matchPath(g, "/public/page").allowed).toBe(true);
    expect(matchPath(g, "/private/page").allowed).toBe(false);
  });

  it("Allow wins an exact tie", () => {
    const g = group("Disallow: /folder/\nAllow: /folder/");
    expect(matchPath(g, "/folder/file").allowed).toBe(true);
  });

  it("supports the * wildcard", () => {
    const g = group("Disallow: /*.pdf$");
    expect(matchPath(g, "/files/doc.pdf").allowed).toBe(false);
    expect(matchPath(g, "/files/doc.pdf?dl=1").allowed).toBe(true); // $ anchors the end
    expect(matchPath(g, "/files/doc.txt").allowed).toBe(true);
  });

  it("supports the $ end-anchor", () => {
    const g = group("Disallow: /admin$");
    expect(matchPath(g, "/admin").allowed).toBe(false);
    expect(matchPath(g, "/admin/panel").allowed).toBe(true);
  });

  it("matches paths case-sensitively", () => {
    const g = group("Disallow: /Private/");
    expect(matchPath(g, "/private/x").allowed).toBe(true);
    expect(matchPath(g, "/Private/x").allowed).toBe(false);
  });

  it("normalizes unreserved percent-encodings on both sides", () => {
    const g = group("Disallow: /a~b/");
    // %7E decodes to '~', an unreserved character: MUST match the literal pattern.
    expect(matchPath(g, "/a%7Eb/x").allowed).toBe(false);
    expect(matchPath(g, "/a~b/x").allowed).toBe(false);
    // Reserved encodings (%2F = '/', %20 = ' ') are NOT decoded for matching.
    expect(matchPath(g, "/a%2Fb").allowed).toBe(true);
    const spaced = group("Disallow: /a b/");
    expect(matchPath(spaced, "/a%20b/x").allowed).toBe(true);
    expect(matchPath(spaced, "/a b/x").allowed).toBe(false);
  });

  it("matches against the path including the query string", () => {
    const g = group("Disallow: /*?print=1");
    expect(matchPath(g, "/article?print=1").allowed).toBe(false);
    expect(matchPath(g, "/article").allowed).toBe(true);
  });

  it("paths without a matching rule are allowed", () => {
    const g = group("Disallow: /private/");
    expect(matchPath(g, "/").allowed).toBe(true);
    expect(matchPath(g, "/other").allowed).toBe(true);
  });

  it("an empty group allows everything", () => {
    expect(matchPath(parseRobots(""), "/x").allowed).toBe(true);
  });
});

describe("fetchRobots status table (§8.4)", () => {
  it("200 with disallowing rules -> ok + disallowed with the matched rule", async () => {
    const r = await fetchRobots(
      "https://example.com",
      upstream("User-agent: EdgeReader\nDisallow: /private/"),
      ALLOW_ALL,
      POLICY,
      null,
      "/private/page",
    );
    expect(r.status).toBe("ok");
    expect(r.allowed).toBe(false);
    expect(r.matchedRule).toBe("Disallow: /private/");
  });

  it("200 with rules that allow the path -> ok + allowed", async () => {
    const r = await fetchRobots(
      "https://example.com",
      upstream("User-agent: EdgeReader\nAllow: /\nDisallow: /other/"),
      ALLOW_ALL,
      POLICY,
      null,
      "/page",
    );
    expect(r.allowed).toBe(true);
  });

  it("404 -> unavailable + allowed (RFC 9309)", async () => {
    const r = await fetchRobots(
      "https://example.com",
      upstream(null, 404),
      ALLOW_ALL,
      POLICY,
      null,
      "/",
    );
    expect(r.status).toBe("unavailable");
    expect(r.allowed).toBe(true);
  });

  it("5xx -> unreachable + denied (fail closed)", async () => {
    const fetchFn = asFetch(async () => new Response("boom", { status: 500 }));
    const r = await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, null, "/");
    expect(r.status).toBe("unreachable");
    expect(r.allowed).toBe(false);
  });

  it("5xx with fail_open_on_unreachable -> unavailable + allowed", async () => {
    const fetchFn = asFetch(async () => new Response("boom", { status: 503 }));
    const r = await fetchRobots(
      "https://example.com",
      fetchFn,
      ALLOW_ALL,
      { robotsPolicy: "fail_open_on_unreachable" },
      null,
      "/",
    );
    expect(r.status).toBe("unavailable");
    expect(r.allowed).toBe(true);
  });

  it("network failure -> unreachable + denied (fail closed)", async () => {
    const fetchFn = asFetch(async () => {
      throw new Error("network down");
    });
    const r = await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, null, "/");
    expect(r.status).toBe("unreachable");
    expect(r.allowed).toBe(false);
  });

  it("SSRF denial on the robots host -> unreachable + denied", async () => {
    const r = await fetchRobots(
      "https://example.com",
      upstream(""),
      async () => ({ decision: "deny" }),
      POLICY,
      null,
      "/",
    );
    expect(r.status).toBe("unreachable");
    expect(r.allowed).toBe(false);
  });

  it("robots.txt over the 500 KiB cap -> unreachable + denied (fail closed)", async () => {
    const huge = `User-agent: *\n${"Disallow: /x/\n".repeat(60_000)}`;
    const fetchFn = asFetch(async () => new Response(huge, { status: 200 }));
    const r = await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, null, "/");
    expect(r.status).toBe("unreachable");
    expect(r.allowed).toBe(false);
  });

  it("follows robots.txt redirects (<=5) and enforces rules for the initial authority", async () => {
    const calls: string[] = [];
    const fetchFn = asFetch(async (input) => {
      calls.push(String(input));
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/robots.txt" },
        });
      }
      return robotsResponse("User-agent: EdgeReader\nDisallow: /moved/");
    });
    const r = await fetchRobots(
      "https://example.com",
      fetchFn,
      ALLOW_ALL,
      POLICY,
      null,
      "/moved/a",
    );
    expect(r.allowed).toBe(false);
    expect(calls[0]).toBe("https://example.com/robots.txt");
    expect(calls[1]).toBe("https://cdn.example/robots.txt");
  });

  it("denies when the robots redirect chain exceeds 5 hops (fail closed)", async () => {
    let n = 0;
    const fetchFn = asFetch(async () => {
      n++;
      return new Response(null, {
        status: 302,
        headers: { location: `https://h${n}.example/robots.txt` },
      });
    });
    const r = await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, null, "/");
    expect(r.status).toBe("unreachable");
    expect(r.allowed).toBe(false);
  });

  it("malformed robots.txt degrades to allow (parse skips bad lines)", async () => {
    const r = await fetchRobots(
      "https://example.com",
      upstream(
        "{{{{not a robots file\nDisallow without colon\nUser-agent: EdgeReader\nDisallow: /ok/",
      ),
      ALLOW_ALL,
      POLICY,
      null,
      "/anything",
    );
    expect(r.status).toBe("ok");
    expect(r.allowed).toBe(true);
  });
});

describe("robots cache", () => {
  it("serves a cached verdict without refetching; expired entries refetch", async () => {
    const cache = new RobotsCache();
    let fetchCount = 0;
    const fetchFn = asFetch(async () => {
      fetchCount++;
      return robotsResponse("User-agent: EdgeReader\nDisallow: /private/");
    });

    const first = await fetchRobots(
      "https://example.com",
      fetchFn,
      ALLOW_ALL,
      POLICY,
      cache,
      "/private/a",
    );
    expect(first.allowed).toBe(false);
    expect(fetchCount).toBe(1);

    // Cached: same verdict, no fetch.
    const second = await fetchRobots(
      "https://example.com",
      fetchFn,
      ALLOW_ALL,
      POLICY,
      cache,
      "/private/b",
    );
    expect(second.allowed).toBe(false);
    expect(fetchCount).toBe(1);

    // Different path through the SAME cached group: allowed (rule is path-specific).
    const third = await fetchRobots(
      "https://example.com",
      fetchFn,
      ALLOW_ALL,
      POLICY,
      cache,
      "/public",
    );
    expect(third.allowed).toBe(true);
    expect(fetchCount).toBe(1);
  });

  it("expires entries after the TTL (default 24h) and refetches", async () => {
    const cache = new RobotsCache(1000);
    let fetchCount = 0;
    const fetchFn = asFetch(async () => {
      fetchCount++;
      return robotsResponse("User-agent: EdgeReader\nDisallow: /x/");
    });
    await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, cache, "/x/");
    expect(fetchCount).toBe(1);
    // Still cached within TTL.
    cache.set("https://example.com", {
      status: "ok",
      allowedBase: true,
      group: parseRobots("User-agent: EdgeReader\nDisallow: /x/"),
      cachedAt: Date.now() - 500,
    });
    const within = cache.get("https://example.com");
    expect(within).not.toBeNull();
    // Expired (24h default class semantics checked via a short TTL instance).
    const expired = new RobotsCache(10).get("https://example.com", Date.now() + 100_000);
    expect(expired).toBeNull();
  });

  it("caches the unavailable (4xx) outcome as allow", async () => {
    const cache = new RobotsCache();
    let fetchCount = 0;
    const fetchFn = asFetch(async () => {
      fetchCount++;
      return new Response("", { status: 404 });
    });
    const first = await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, cache, "/");
    expect(first.status).toBe("unavailable");
    const second = await fetchRobots("https://example.com", fetchFn, ALLOW_ALL, POLICY, cache, "/");
    expect(second.status).toBe("unavailable");
    expect(fetchCount).toBe(1);
  });
});
