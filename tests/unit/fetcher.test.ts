/**
 * Responsibility: Unit tests for core/fetcher.ts — streaming, redirects, timeouts, content-type
 * allowlist, advisory compressed cap, and encoding sniff. All offline; fetch is injected.
 * Error-code assertions go through the shared expectErrorCode fixture (§6.2/§6.3 limits).
 */
import { describe, expect, it } from "vitest";
import { fetchPage } from "../../src/core/fetcher";
import {
  abortableFetch,
  allowAll,
  asFetch,
  erroringBody,
  expectErrorCode,
  htmlResponse,
  rawResponse,
  redirectResponse,
  spyGetReader,
  streamBody,
} from "../helpers/fetch-fixtures";

describe("fetcher", () => {
  it("happy path returns html", async () => {
    const fetchFn = asFetch(async () => htmlResponse("<html></html>"));
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.status).toBe(200);
      expect(r.encodingUsed).toBe("utf-8");
      expect(r.redirectCount).toBe(0);
    }
  });

  it("redirect chain of 6 exceeds the 5-hop cap with RESOURCE_LIMIT_EXCEEDED", async () => {
    const fetchFn = asFetch(async () => redirectResponse("http://example.com/next"));
    const error = expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, allowAll),
      "RESOURCE_LIMIT_EXCEEDED",
    );
    expect(error.details?.redirects).toBe(5);
  });

  it("per-hop timeout yields TIMEOUT with hop_index", async () => {
    const error = expectErrorCode(
      await fetchPage("http://example.com/", abortableFetch(), {
        ...allowAll,
        perHopTimeoutMs: 20,
      }),
      "TIMEOUT",
    );
    expect(error.hop_index).toBe(0);
    expect(typeof error.elapsed_ms).toBe("number");
  });

  it("image/png is rejected before any body read", async () => {
    const body = streamBody([new TextEncoder().encode("binary")]);
    const getReader = spyGetReader(body);
    const fetchFn = asFetch(async () => rawResponse(body, 200, { "content-type": "image/png" }));
    expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, allowAll),
      "UNSUPPORTED_CONTENT_TYPE",
    );
    expect(getReader.calls()).toBe(0);
  });

  it("Content-Length above the advisory compressed cap is rejected before body read", async () => {
    const body = streamBody([new TextEncoder().encode("x")]);
    const getReader = spyGetReader(body);
    const fetchFn = asFetch(async () =>
      rawResponse(body, 200, {
        "content-type": "text/html",
        "content-length": String(3 * 1024 * 1024),
      }),
    );
    const error = expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, allowAll),
      "RESOURCE_LIMIT_EXCEEDED",
    );
    expect(error.details?.compressed_cap).toBe(2 * 1024 * 1024);
    expect(getReader.calls()).toBe(0);
  });

  it("sniffs meta charset and reports declared vs used", async () => {
    const fetchFn = asFetch(async () =>
      htmlResponse('<html><head><meta charset="iso-8859-1"></head><body>x</body></html>'),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("iso-8859-1");
      expect(r.encodingUsed).toBe("iso-8859-1");
    }
  });

  it("HTTP charset wins over meta charset", async () => {
    const fetchFn = asFetch(async () =>
      htmlResponse('<html><head><meta charset="iso-8859-1"></head><body>x</body></html>', 200, {
        "content-type": "text/html; charset=windows-1252",
      }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("windows-1252");
      expect(r.encodingUsed).toBe("windows-1252");
    }
  });

  it("rejects a URL longer than 8 KB with RESOURCE_LIMIT_EXCEEDED", async () => {
    const long = `http://example.com/${"a".repeat(9000)}`;
    expectErrorCode(await fetchPage(long, undefined, allowAll), "RESOURCE_LIMIT_EXCEEDED");
  });
});

describe("fetcher edge cases", () => {
  it("maps a persistent network error to UPSTREAM_FAILURE", async () => {
    const fetchFn = asFetch(async () => {
      throw new Error("boom");
    });
    expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "UPSTREAM_FAILURE");
  });

  it("retries once on 502 then succeeds", async () => {
    let calls = 0;
    const fetchFn = asFetch(async () => {
      calls++;
      if (calls === 1) return rawResponse(null, 502);
      return htmlResponse("<html>ok</html>");
    });
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) expect(r.html).toContain("ok");
    expect(calls).toBe(2);
  });

  it("maps a body read failure to UPSTREAM_FAILURE", async () => {
    const fetchFn = asFetch(async () =>
      rawResponse(erroringBody("read fail"), 200, { "content-type": "text/html" }),
    );
    expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "UPSTREAM_FAILURE");
  });

  it("detects a UTF-8 BOM and strips it", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("<html>x</html>")]);
    const fetchFn = asFetch(async () => rawResponse(bytes, 200, { "content-type": "text/html" }));
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("utf-8");
      expect(r.html.startsWith("<html>")).toBe(true);
    }
  });

  it("reads charset from a meta content attribute", async () => {
    const fetchFn = asFetch(async () =>
      htmlResponse(
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"></head></html>',
      ),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) expect(r.encodingUsed).toBe("iso-8859-1");
  });

  it("falls back to utf-8 for an unknown declared charset", async () => {
    const fetchFn = asFetch(async () =>
      htmlResponse("<html>x</html>", 200, { "content-type": "text/html; charset=x-bogus" }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("x-bogus");
      expect(r.encodingUsed).toBe("utf-8");
    }
  });

  it("fails closed with ROBOTS_UNREACHABLE", async () => {
    const fetchFn = asFetch(async () => htmlResponse("<html></html>"));
    expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, {
        ...allowAll,
        robots: async () => ({ status: "unreachable", allowed: false }),
      }),
      "ROBOTS_UNREACHABLE",
    );
  });

  it("returns ROBOTS_DISALLOWED when robots forbids the path", async () => {
    const fetchFn = asFetch(async () => htmlResponse("<html></html>"));
    expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, {
        ...allowAll,
        robots: async () => ({ status: "ok", allowed: false }),
      }),
      "ROBOTS_DISALLOWED",
    );
  });

  it("blocks a denied SSRF verdict with INVALID_INPUT", async () => {
    const fetchFn = asFetch(async () => htmlResponse("<html></html>"));
    expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, {
        ...allowAll,
        ssrf: async () => ({ decision: "deny", reason: "PRIVATE_ADDRESS", resolved: [] }),
      }),
      "INVALID_INPUT",
    );
  });

  it("rejects a redirect without a Location header", async () => {
    const fetchFn = asFetch(async () => redirectResponse(null, 302));
    expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "UPSTREAM_FAILURE");
  });

  it("rejects an unparseable redirect target", async () => {
    const fetchFn = asFetch(async () => redirectResponse("http://[bad", 302));
    expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "INVALID_INPUT");
  });

  it("maps a 5xx upstream to UPSTREAM_FAILURE", async () => {
    const fetchFn = asFetch(async () => rawResponse("nope", 500));
    expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "UPSTREAM_FAILURE");
  });

  it("enforces the total timeout across hops", async () => {
    expectErrorCode(
      await fetchPage("http://example.com/", abortableFetch(), {
        ...allowAll,
        totalTimeoutMs: 10,
        perHopTimeoutMs: 1000,
      }),
      "TIMEOUT",
    );
  });
});
