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

  // --- POST redirect safety (token binds one exact origin; body must
  // never be replayed cross-origin or over a plaintext downgrade) ---
  function postSequence(status: number, location: string) {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchFn = async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? "GET", body: init?.body });
      if (calls.length === 1) {
        return new Response("", { status, headers: { location } });
      }
      return new Response("<html><body>landed</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    return { calls, fetchFn: fetchFn as typeof fetch };
  }

  it.each([301, 302, 303])("POST %i redirect converts to GET and drops body", async (status) => {
    const { calls, fetchFn } = postSequence(status, "/other");
    const r = await fetchPage("https://93.184.216.34/submit", {
      method: "POST",
      body: "secretfield=hunter2",
      fetchFn,
    });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.body).toBeUndefined();
  });

  it("POST 307 same-origin preserves method and body", async () => {
    const { calls, fetchFn } = postSequence(307, "/other");
    const r = await fetchPage("https://93.184.216.34/submit", {
      method: "POST",
      body: "a=1",
      fetchFn,
    });
    expect(r.ok).toBe(true);
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.body).toBe("a=1");
  });

  it("POST 307 cross-origin is denied without a second request", async () => {
    const { calls, fetchFn } = postSequence(307, "https://93.184.216.35/other");
    const r = await fetchPage("https://93.184.216.34/submit", {
      method: "POST",
      body: "secretfield=hunter2",
      fetchFn,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("post-cross-origin-redirect");
    expect(calls).toHaveLength(1);
  });

  it("POST https->http redirect is denied without a second request", async () => {
    const { calls, fetchFn } = postSequence(302, "http://93.184.216.34/other");
    const r = await fetchPage("https://93.184.216.34/submit", {
      method: "POST",
      body: "secretfield=hunter2",
      fetchFn,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("post-downgrade-redirect");
    expect(calls).toHaveLength(1);
  });

  // --- advertised timeouts must bound pre-network awaits and the body ---
  it("total deadline bounds a slow destination policy", async () => {
    const started = Date.now();
    const r = await fetchPage("https://93.184.216.34/", {
      fetchFn: async () =>
        new Response("<html>ok</html>", { headers: { "content-type": "text/html" } }),
      limits: { totalTimeoutMs: 100, perHopTimeoutMs: 5_000 },
      destinationPolicy: async () => {
        await new Promise((res) => setTimeout(res, 600));
        return { allowed: true };
      },
    });
    expect(Date.now() - started).toBeLessThan(400);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("TIMEOUT");
  }, 5_000);

  it("total deadline bounds a slow SSRF check", async () => {
    const started = Date.now();
    const r = await fetchPage("https://slow.example/", {
      fetchFn: async () =>
        new Response("<html>ok</html>", {
          headers: { "content-type": "text/html" },
        }),
      limits: { totalTimeoutMs: 100, perHopTimeoutMs: 5_000 },
      ssrfCheckFn: async () => {
        await new Promise((res) => setTimeout(res, 600));
        return { decision: "allow" as const, reason: "test", resolved: [] };
      },
    });
    expect(Date.now() - started).toBeLessThan(400);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("TIMEOUT");
  }, 5_000);

  it("per-hop deadline bounds a slow body", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("<html><body>slow</body></html>"));
          controller.close();
        }, 350);
      },
    });
    const r = await fetchPage("https://93.184.216.34/", {
      fetchFn: async () =>
        new Response(stream, { status: 200, headers: { "content-type": "text/html" } }),
      limits: { perHopTimeoutMs: 50, totalTimeoutMs: 5_000 },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("TIMEOUT");
  }, 5_000);

  // --- charset is decoded as declared and reported truthfully ---
  it("decodes windows-1252 bodies with the declared charset", async () => {
    const bytes = new Uint8Array([
      ...new TextEncoder().encode("<html><body>"),
      0x93,
      ..."quotes".split("").map((c) => c.charCodeAt(0)),
      0x94,
      ...new TextEncoder().encode("</body></html>"),
    ]);
    const r = await fetchOf(
      () =>
        new Response(bytes, {
          status: 200,
          headers: { "content-type": "text/html; charset=windows-1252" },
        }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.body).toContain("\u201Cquotes\u201D");
      expect(r.encodingUsed).toBe("windows-1252");
      expect(r.encodingDeclared).toBe("windows-1252");
    }
  });

  // --- fixed headers win; caller credentials never reach the wire ---
  it("strips credential headers and fixed headers win", async () => {
    let seen: Record<string, string> = {};
    const r = await fetchPage("https://93.184.216.34/", {
      fetchFn: async (_input: unknown, init?: RequestInit) => {
        seen = (init?.headers ?? {}) as Record<string, string>;
        return new Response("<html>ok</html>", { headers: { "content-type": "text/html" } });
      },
      headers: {
        Authorization: "Bearer secret",
        Cookie: "a=b",
        "User-Agent": "evil",
        "X-Custom": "1",
      },
    });
    expect(r.ok).toBe(true);
    const keys = Object.keys(seen).map((k) => k.toLowerCase());
    expect(keys).not.toContain("authorization");
    expect(keys).not.toContain("cookie");
    expect(seen["User-Agent"]).toContain("EdgeReader/1.0");
    expect(seen["X-Custom"]).toBe("1");
  });

  // --- ALLOW_SINGLE_LABEL_HOSTS is honored end-to-end by the fetcher ---
  it("single-label hosts require the deployment flag in the fetcher", async () => {
    const spy = vi.fn(
      async () => new Response("<html>ok</html>", { headers: { "content-type": "text/html" } }),
    );
    const denied = await fetchPage("http://intranet/", {
      fetchFn: spy as typeof fetch,
      ssrfCheckFn: allowSsrf,
    });
    expect(denied.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    const allowed = await fetchPage("http://intranet/", {
      fetchFn: spy as typeof fetch,
      ssrfCheckFn: allowSsrf,
      allowSingleLabelHosts: true,
    });
    expect(allowed.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
