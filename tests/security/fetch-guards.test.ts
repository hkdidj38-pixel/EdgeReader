/**
 * Responsibility: Security tests for core/fetcher.ts — decompressed gzip-bomb cap, redirect-to-
 * private-IP blocking (asserting no second fetch), and Content-Encoding rejection. All offline.
 * Error-code assertions go through the shared expectErrorCode fixture; the two encoding-rejection
 * cases share one local helper instead of copying the setup twice.
 */
import { describe, expect, it, vi } from "vitest";
import { fetchPage } from "../../src/core/fetcher";
import {
  allowAll,
  asFetch,
  expectErrorCode,
  rawResponse,
  redirectResponse,
  spyGetReader,
  streamBody,
} from "../helpers/fetch-fixtures";

/** Build an HTML response carrying a rejected Content-Encoding; assert UPSTREAM_FAILURE and
 * that the body was never read. Returns the getReader call count for the caller's assertion. */
async function encodingRejectionCalls(encoding: string): Promise<number> {
  const body = streamBody([new TextEncoder().encode("data")]);
  const getReader = spyGetReader(body);
  const fetchFn = asFetch(async () =>
    rawResponse(body, 200, {
      "content-type": "text/html",
      "content-encoding": encoding,
    }),
  );
  expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "UPSTREAM_FAILURE");
  return getReader.calls();
}

describe("fetcher security guards", () => {
  it("decompressed bomb is stopped at the 3 MiB cap with RESOURCE_LIMIT_EXCEEDED", async () => {
    // Workers hands us decompressed bytes; simulate an 8 MiB body with no Content-Length.
    const chunk = new Uint8Array(1024 * 1024);
    chunk.fill(0x61);
    const body = streamBody(Array.from({ length: 8 }, () => chunk));
    const fetchFn = asFetch(async () => rawResponse(body, 200, { "content-type": "text/html" }));
    const error = expectErrorCode(
      await fetchPage("http://example.com/", fetchFn, allowAll),
      "RESOURCE_LIMIT_EXCEEDED",
    );
    expect(error.details?.decompressed_cap).toBe(3 * 1024 * 1024);
  });

  it("redirect to a private IP is blocked and never re-fetches 127.0.0.1", async () => {
    const fetchFn = vi.fn(asFetch(async () => redirectResponse("http://127.0.0.1/")));
    expectErrorCode(await fetchPage("http://example.com/", fetchFn, allowAll), "INVALID_INPUT");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalledWith(expect.stringContaining("127.0.0.1"));
    const calledUrls = fetchFn.mock.calls.map((call) => String(call[0]));
    expect(calledUrls).toContain("http://example.com/");
    expect(calledUrls.some((url) => url.includes("127.0.0.1"))).toBe(false);
  });

  it("a surviving Content-Encoding is UPSTREAM_FAILURE before the body is read", async () => {
    expect(await encodingRejectionCalls("gzip")).toBe(0);
  });

  it("unknown Content-Encoding is UPSTREAM_FAILURE before the body is read", async () => {
    expect(await encodingRejectionCalls("magic")).toBe(0);
  });
});
