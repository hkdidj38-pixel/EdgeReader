/**
 * Responsibility: Unit tests for core/fetcher.ts — streaming, redirects, timeouts, content-type
 * allowlist, encoding sniff, and decompression. All offline; fetch is injected.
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

async function gzipBytes(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  void writer.write(data);
  void writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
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

  it("decompresses a gzip body", async () => {
    const gz = await gzipBytes(new TextEncoder().encode("<html><body>hi</body></html>"));
    const fetchFn = asFetch(
      async () =>
        new Response(gz, {
          status: 200,
          headers: { "content-type": "text/html", "content-encoding": "gzip" },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("html" in r).toBe(true);
    if ("html" in r) expect(r.html).toContain("hi");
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
