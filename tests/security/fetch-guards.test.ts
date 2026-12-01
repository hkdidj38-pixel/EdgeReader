/**
 * Responsibility: Security tests for core/fetcher.ts — gzip-bomb cap, redirect-to-private-IP
 * blocking with zero body read, and unknown Content-Encoding rejection. All offline.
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

describe("fetcher security guards", () => {
  it("gzip bomb is stopped at the decompressed cap with RESOURCE_LIMIT_EXCEEDED", async () => {
    // 8 MiB of highly compressible data -> tiny on the wire, huge when inflated.
    const payload = new Uint8Array(8 * 1024 * 1024);
    payload.fill(0x61);
    const gz = await gzipBytes(payload);
    expect(gz.byteLength).toBeLessThan(2 * 1024 * 1024);
    const fetchFn = asFetch(
      async () =>
        new Response(gz, {
          status: 200,
          headers: { "content-type": "text/html", "content-encoding": "gzip" },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("redirect to a private IP is blocked with zero body read", async () => {
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("secret"));
        controller.close();
      },
    });
    const originalGetReader = body.getReader.bind(body);
    let getReaderCalls = 0;
    body.getReader = ((...args: Parameters<typeof originalGetReader>) => {
      getReaderCalls++;
      return originalGetReader(...args);
    }) as typeof originalGetReader;
    const fetchFn = asFetch(async () => {
      calls++;
      return new Response(body, { status: 302, headers: { location: "http://127.0.0.1/" } });
    });
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("INVALID_INPUT");
    expect(calls).toBe(1);
    expect(getReaderCalls).toBe(0);
  });

  it("unknown Content-Encoding is UPSTREAM_FAILURE before the body is read", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data"));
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
          headers: { "content-type": "text/html", "content-encoding": "magic" },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UPSTREAM_FAILURE");
    expect(getReaderCalls).toBe(0);
  });

  it("invalid gzip body maps to UPSTREAM_FAILURE, not a crash", async () => {
    const notGzip = new TextEncoder().encode("this is not gzip data at all");
    const fetchFn = asFetch(
      async () =>
        new Response(notGzip, {
          status: 200,
          headers: { "content-type": "text/html", "content-encoding": "gzip" },
        }),
    );
    const r = await fetchPage("http://example.com/", fetchFn, allowAll);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("UPSTREAM_FAILURE");
  });
});
