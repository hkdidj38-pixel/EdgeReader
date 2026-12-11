import { describe, expect, it, vi } from "vitest";
import { fetchPage } from "../../src/core/fetcher";

const allowSsrf = async () => ({ decision: "allow" as const, reason: "test", resolved: [] });

async function fetchOf(
  make: () => Response | Promise<Response>,
  opts: Omit<Parameters<typeof fetchPage>[1], "fetchFn"> = {},
) {
  return fetchPage("https://93.184.216.34/", { ...opts, fetchFn: async () => make() });
}

describe("fetcher", () => {
  it("fetches a public IP-literal page", async () => {
    const r = await fetchOf(
      () =>
        new Response("<html><body>ok</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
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
    const r = await fetchOf(
      () =>
        new Response("%PDF-1.4", { status: 200, headers: { "content-type": "application/pdf" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("UNSUPPORTED_CONTENT_TYPE");
  });

  it("blocks a redirect to a private destination", async () => {
    const r = await fetchOf(
      () => new Response("", { status: 302, headers: { location: "http://127.0.0.1/secret" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_INPUT");
  });

  it("stops a redirect loop at the cap", async () => {
    const r = await fetchOf(
      () => new Response("", { status: 302, headers: { location: "https://93.184.216.34/loop" } }),
    );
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
    const r = await fetchOf(
      () => new Response(big, { status: 200, headers: { "content-type": "text/html" } }),
    );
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
    const r = await fetchOf(
      () => new Response(stream, { status: 200, headers: { "content-type": "text/html" } }),
      { ssrfCheckFn: allowSsrf },
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.body).toContain("chunked");
  });

  it("classifies a 5xx as upstream failure", async () => {
    const r = await fetchOf(() => new Response("err", { status: 503 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("UPSTREAM_FAILURE");
  });

  // F13: per-host limiter is actually invoked per hop (was defined but never
  // called anywhere). Denial must stop the hop before any network request.
  it("invokes hostRateCheck with the canonical host and blocks when denied", async () => {
    const seen: string[] = [];
    const spy = vi.fn(async () => new Response("x", { status: 200 }));
    const r = await fetchPage("https://93.184.216.34/page", {
      fetchFn: spy,
      hostRateCheck: (host) => {
        seen.push(host);
        return { allowed: false, retryAfterSec: 30 };
      },
    });
    expect(seen).toEqual(["93.184.216.34"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("RATE_LIMITED");
    expect(spy).not.toHaveBeenCalled();
  });

  it("checks the host on redirect hops too and allows when permitted", async () => {
    const seen: string[] = [];
    let calls = 0;
    const r = await fetchPage("https://93.184.216.34/a", {
      fetchFn: async () => {
        calls++;
        return calls === 1
          ? new Response("", { status: 302, headers: { location: "https://93.184.216.34/b" } })
          : new Response("<html><body>ok</body></html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
      },
      hostRateCheck: (host) => {
        seen.push(host);
        return { allowed: true, retryAfterSec: 0 };
      },
    });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(["93.184.216.34", "93.184.216.34"]);
  });

  it("fails closed (RATE_LIMITED) when the host check throws", async () => {
    const spy = vi.fn(async () => new Response("x", { status: 200 }));
    const r = await fetchPage("https://93.184.216.34/", {
      fetchFn: spy,
      hostRateCheck: () => {
        throw new Error("boom");
      },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("RATE_LIMITED");
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not invoke hostRateCheck in robots mode", async () => {
    const seen: string[] = [];
    const r = await fetchPage("https://93.184.216.34/robots.txt", {
      mode: "robots",
      fetchFn: async () =>
        new Response("User-agent: *\nAllow: /\n", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      hostRateCheck: (host) => {
        seen.push(host);
        return { allowed: false, retryAfterSec: 30 };
      },
    });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([]);
  });
});
