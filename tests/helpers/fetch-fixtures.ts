/**
 * Responsibility: Shared offline fetch fixtures/helpers for the fetcher unit and security tests.
 * Keeps mock Response/ReadableStream builders, the injected-fetch plumbing, and the shared
 * error-code assertion in one place so unit and security tests do not copy them.
 */
import { expect } from "vitest";
import type { FetchError, FetchOptions, FetchResult } from "../../src/core/fetcher";

/** Robots/SSRF stubs that allow every hop (tests exercise the fetcher, not the network). */
export const allowAll: FetchOptions = {
  robots: async () => ({ status: "ok", allowed: true }),
  ssrf: async () => ({ decision: "allow", reason: "OK", resolved: [] }),
};

/** Cast a plain async function to the Workers `fetch` type for injection. */
export function asFetch(
  fn: (input: string, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return fn as unknown as typeof fetch;
}

/**
 * Assert a fetchPage result is an error carrying the given §9 code, and return the narrowed
 * error so tests can keep asserting on details/hop_index without repeating the type-guard dance.
 */
export function expectErrorCode(
  result: FetchResult | FetchError,
  code: string,
): FetchError["error"] {
  expect("error" in result).toBe(true);
  if (!("error" in result)) {
    throw new Error(`Expected fetch error "${code}" but the fetch succeeded`);
  }
  expect(result.error.code).toBe(code);
  return result.error;
}

/** A Response with a text/html content-type (extra headers override). */
export function htmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
}

/** A Response with explicit headers and no implicit content-type. */
export function rawResponse(
  body: BodyInit | null,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers });
}

/** A redirect Response; `location === null` omits the Location header. */
export function redirectResponse(location: string | null, status = 302): Response {
  const headers: Record<string, string> = {};
  if (location !== null) headers.location = location;
  return new Response(null, { status, headers });
}

/** A ReadableStream that emits the given chunks then closes. */
export function streamBody(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** A ReadableStream that errors on first read. */
export function erroringBody(message: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error(message));
    },
  });
}

/** Wrap a body so the number of `getReader()` calls can be asserted (zero-body-read tests). */
export function spyGetReader(body: ReadableStream<Uint8Array>): { calls: () => number } {
  const original = body.getReader.bind(body);
  let count = 0;
  body.getReader = ((...args: Parameters<typeof original>) => {
    count++;
    return original(...args);
  }) as typeof original;
  return { calls: () => count };
}

/** A fetch stub that never resolves and rejects only when the per-hop/total AbortController fires. */
export function abortableFetch(): typeof fetch {
  return asFetch(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
}
