/**
 * Responsibility: Unit tests for core/fetcher.ts — streaming, redirects, timeouts, content-type
 * allowlist, advisory compressed cap, and encoding sniff. All offline; fetch is injected.
 */
import { describe, expect, it } from "vitest";
import { type FetchOptions, fetchPage } from "../../src/core/fetcher";

const allowAll: FetchOptions = {
  robots: async () => ({ status: "ok", allowed: true }),
  ssrf: async () => ({ decision: "allow", reason: "OK", resolved: [] }),
};

function asFetch(fn: (input: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return fn as unknown as typeof fetch;
}

describe("fetcher", () => {
  it("happy path returns html", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.status).toBe(200);
      expect(r.encodingUsed).toBe("utf-8");
      expect(r.redirectCount).toBe(0);
    }
  });

  it("redirect chain of 6 exceeds the 5-hop cap with RESOURCE_LIMIT_EXCEEDED", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response(null, { status: 302, headers: { location: "http://example.com/next" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
      expect(r.error.details?.redirects).toBe(5);
    }
  });

  it("per-hop timeout yields TIMEOUT with hop_index", async () => {
    const fetchFn = asFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, { ...allowAll, perHopTimeoutMs: 20 });
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error.code).toBe("TIMEOUT");
      expect(r.error.hop_index).toBe(0);
      expect(typeof r.error.elapsed_ms).toBe("number");
    }
  });

  it("image/png is rejected before any body read", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("binary"));
        controller.close();
      },
    });
    const originalGetReader = body.getReader.bind(body);
    let getReaderCalls = 0;
    body.getReader = ((...args: Parameters<typeof originalGetReader>) => {
      getReaderCalls++;
      return originalGetReader(...args);
    }) as typeof originalGetReader;
    const fetchFn = asFetch(
      async () => new Response(body, { status: 200, headers: { "content-type": "image/png" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UNSUPPORTED_CONTENT_TYPE");
    expect(getReaderCalls).toBe(0);
  });

  it("Content-Length above the advisory compressed cap is rejected before body read", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x"));
        controller.close();
      },
    });
    const originalGetReader = body.getReader.bind(body);
    let getReaderCalls = 0;
    body.getReader = ((...args: Parameters<typeof originalGetReader>) => {
      getReaderCalls++;
      return originalGetReader(...args);
    }) as typeof originalGetReader;
    const fetchFn = asFetch(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/html", "content-length": String(3 * 1024 * 1024) },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
      expect(r.error.details?.compressed_cap).toBe(2 * 1024 * 1024);
    }
    expect(getReaderCalls).toBe(0);
  });

  it("sniffs meta charset and reports declared vs used", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response('<html><head><meta charset="iso-8859-1"></head><body>x</body></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("iso-8859-1");
      expect(r.encodingUsed).toBe("iso-8859-1");
    }
  });

  it("HTTP charset wins over meta charset", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response('<html><head><meta charset="iso-8859-1"></head><body>x</body></html>', {
          status: 200,
          headers: { "content-type": "text/html; charset=windows-1252" },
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
    const r = await fetchPage(long, undefined, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });
});

describe("fetcher edge cases", () => {
  it("maps a persistent network error to UPSTREAM_FAILURE", async () => {
    const fetchFn = asFetch(async () => {
      throw new Error("boom");
    });
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UPSTREAM_FAILURE");
  });

  it("retries once on 502 then succeeds", async () => {
    let calls = 0;
    const fetchFn = asFetch(async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 502 });
      return new Response("<html>ok</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) expect(r.html).toContain("ok");
    expect(calls).toBe(2);
  });

  it("maps a body read failure to UPSTREAM_FAILURE", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("read fail"));
      },
    });
    const fetchFn = asFetch(
      async () => new Response(body, { status: 200, headers: { "content-type": "text/html" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UPSTREAM_FAILURE");
  });

  it("detects a UTF-8 BOM and strips it", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("<html>x</html>")]);
    const fetchFn = asFetch(
      async () => new Response(bytes, { status: 200, headers: { "content-type": "text/html" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("utf-8");
      expect(r.html.startsWith("<html>")).toBe(true);
    }
  });

  it("reads charset from a meta content attribute", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response(
          '<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"></head></html>',
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) expect(r.encodingUsed).toBe("iso-8859-1");
  });

  it("falls back to utf-8 for an unknown declared charset", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response("<html>x</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=x-bogus" },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) {
      expect(r.encodingDeclared).toBe("x-bogus");
      expect(r.encodingUsed).toBe("utf-8");
    }
  });

  it("fails closed with ROBOTS_UNREACHABLE", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, {
      ...allowAll,
      robots: async () => ({ status: "unreachable", allowed: false }),
    });
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("ROBOTS_UNREACHABLE");
  });

  it("returns ROBOTS_DISALLOWED when robots forbids the path", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, {
      ...allowAll,
      robots: async () => ({ status: "ok", allowed: false }),
    });
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("ROBOTS_DISALLOWED");
  });

  it("blocks a denied SSRF verdict with INVALID_INPUT", async () => {
    const fetchFn = asFetch(
      async () =>
        new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, {
      ...allowAll,
      ssrf: async () => ({ decision: "deny", reason: "PRIVATE_ADDRESS", resolved: [] }),
    });
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("INVALID_INPUT");
  });

  it("rejects a redirect without a Location header", async () => {
    const fetchFn = asFetch(async () => new Response(null, { status: 302 }));
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UPSTREAM_FAILURE");
  });

  it("rejects an unparseable redirect target", async () => {
    const fetchFn = asFetch(
      async () => new Response(null, { status: 302, headers: { location: "http://[bad" } }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("INVALID_INPUT");
  });

  it("maps a 5xx upstream to UPSTREAM_FAILURE", async () => {
    const fetchFn = asFetch(async () => new Response("nope", { status: 500 }));
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UPSTREAM_FAILURE");
  });

  it("enforces the total timeout across hops", async () => {
    const fetchFn = asFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, {
      ...allowAll,
      totalTimeoutMs: 10,
      perHopTimeoutMs: 1000,
    });
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("TIMEOUT");
  });
});
