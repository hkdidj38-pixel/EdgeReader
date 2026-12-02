import { describe, expect, it, vi } from "vitest";
import { fetchPage } from "../../src/core/fetcher";

const allowSsrf = async () => ({ decision: "allow" as const, reason: "test", resolved: [] });

describe("fetcher", () => {
  it("fetches a public IP-literal page", async () => {
    const fetchFn = async () =>
      new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.body).toContain("ok");
  });

  it("blocks a private IP literal without fetching", async () => {
    const spy = vi.fn(async () => new Response("x", { status: 200 }));
    const r = await fetchPage("http://127.0.0.1/", { fetchFn: spy });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_INPUT");
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects an invalid content type", async () => {
    const fetchFn = async () =>
      new Response("%PDF-1.4", { status: 200, headers: { "content-type": "application/pdf" } });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("UNSUPPORTED_CONTENT_TYPE");
  });

  it("blocks a redirect to a private destination", async () => {
    const fetchFn = async () =>
      new Response("", { status: 302, headers: { location: "http://127.0.0.1/secret" } });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_INPUT");
  });

  it("stops a redirect loop at the cap", async () => {
    const fetchFn = async () =>
      new Response("", { status: 302, headers: { location: "https://93.184.216.34/loop" } });
    const r = await fetchPage("https://93.184.216.34/loop", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("times out a hanging hop", async () => {
    const fetchFn = (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    const r = await fetchPage("https://93.184.216.34/", {
      fetchFn: fetchFn as typeof fetch,
      limits: { perHopTimeoutMs: 30, totalTimeoutMs: 100 },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("TIMEOUT");
  });

  it("enforces the decompressed size cap", async () => {
    const big = "a".repeat(4 * 1024 * 1024);
    const fetchFn = async () =>
      new Response(big, { status: 200, headers: { "content-type": "text/html" } });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("reads a chunked response", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<html>"));
        controller.enqueue(new TextEncoder().encode("chunked"));
        controller.enqueue(new TextEncoder().encode("</html>"));
        controller.close();
      },
    });
    const fetchFn = async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn, ssrfCheckFn: allowSsrf });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.body).toContain("chunked");
  });

  it("classifies a 5xx as upstream failure", async () => {
    const fetchFn = async () => new Response("err", { status: 503 });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("UPSTREAM_FAILURE");
  });
});
