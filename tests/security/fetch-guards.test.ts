import { describe, expect, it } from "vitest";
import { fetchPage } from "../../src/core/fetcher";

describe("fetch guards (security)", () => {
  it("never fetches a private IP literal", async () => {
    let called = false;
    const fetchFn = async () => {
      called = true;
      return new Response("x");
    };
    const r = await fetchPage("http://10.0.0.1/", { fetchFn });
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
  });

  it("rejects credentials in the URL before fetching", async () => {
    let called = false;
    const fetchFn = async () => {
      called = true;
      return new Response("x");
    };
    const r = await fetchPage("http://user:pass@93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
  });

  it("does not follow a redirect to a metadata endpoint", async () => {
    const fetchFn = async () =>
      new Response("", { status: 302, headers: { location: "http://169.254.169.254/" } });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_INPUT");
  });

  it("enforces the cap on a streamed oversized body", async () => {
    const chunk = new TextEncoder().encode("a".repeat(1024 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 4; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const fetchFn = async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
    const r = await fetchPage("https://93.184.216.34/", { fetchFn });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });
});
