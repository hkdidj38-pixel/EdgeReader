/**
 * Responsibility: Native Node.js 24 raw HTTP transport implementing the shared
 * TransportFn port from src/core/fetcher.ts. Exactly one request per invocation;
 * no redirect following, no implicit decompression, no cookie jar, no credential
 * forwarding. Response bodies are the raw encoded entity bytes, streamed with
 * pull-based backpressure; cancellation and AbortSignal destroy the request and
 * response deterministically.
 *
 * SECURITY BOUNDARY: this adapter performs NO destination policy. URL validation
 * and DNS prechecks belong to the shared fetcher (core/url-policy, security/ssrf),
 * and connection-time destination enforcement does not exist yet (S3). Until S3,
 * this transport is fixture-only (controlled local servers); do not route
 * arbitrary external URLs through it. It establishes no SSRF protection by itself.
 */

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { BodyDecoder } from "../../src/core/body-codec";
import type { TransportFn, TransportHeaders, TransportResponse } from "../../src/core/fetcher";

/** Only these caller headers may reach the wire; everything else is dropped. */
const ALLOWED_REQUEST_HEADERS = new Set([
  "user-agent",
  "accept",
  "accept-encoding",
  "content-type",
  "content-length",
]);

export interface NodeHttpTransportOptions {
  /** Socket inactivity timeout forwarded to the request; the shared fetcher's AbortSignal remains authoritative. */
  timeoutMs?: number;
}

function abortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function filterRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (ALLOWED_REQUEST_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

function normalizeHeaders(raw: Record<string, string | string[] | undefined>): TransportHeaders {
  const normalized = new Map<string, string>();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    normalized.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : value);
  }
  return {
    get(name: string): string | null {
      return normalized.get(name.toLowerCase()) ?? null;
    },
  };
}

export function createNodeHttpTransport(options: NodeHttpTransportOptions = {}): TransportFn {
  return (url, init) =>
    new Promise<TransportResponse>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        reject(new TypeError(`invalid URL: ${url}`));
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        reject(new TypeError(`unsupported protocol: ${parsed.protocol}`));
        return;
      }
      if (parsed.username !== "" || parsed.password !== "") {
        reject(new TypeError("URL credentials are not allowed"));
        return;
      }
      if (init.signal.aborted) {
        reject(abortError());
        return;
      }

      const requestFn = parsed.protocol === "https:" ? httpsRequest : httpRequest;
      let settled = false;
      let tornDown = false;
      let responseCleanup: (() => void) | null = null;

      const teardown = (err?: Error): void => {
        if (tornDown) return;
        tornDown = true;
        init.signal.removeEventListener("abort", onAbort);
        responseCleanup?.();
        try {
          req.destroy(err);
        } catch {
          /* ignore */
        }
      };
      const onAbort = (): void => {
        const err = abortError();
        teardown(err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const req = requestFn(
        parsed,
        {
          method: init.method,
          headers: filterRequestHeaders(init.headers),
          // One socket per request: no pooling, no lingering keep-alive sockets.
          agent: false,
        },
        (res) => {
          settled = true;
          const iterator = res[Symbol.asyncIterator]();
          let cancelled = false;
          let finished = false;
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (cancelled) return;
              try {
                const { done, value } = await iterator.next();
                if (cancelled) return;
                if (done) {
                  finished = true;
                  teardown();
                  controller.close();
                  return;
                }
                controller.enqueue(value as Uint8Array);
              } catch (err) {
                if (cancelled) return;
                teardown();
                controller.error(err);
              }
            },
            cancel() {
              cancelled = true;
              teardown();
              try {
                res.destroy();
              } catch {
                /* ignore */
              }
            },
          });
          responseCleanup = () => {
            try {
              res.destroy();
            } catch {
              /* ignore */
            }
          };
          resolve({
            status: res.statusCode ?? 0,
            headers: normalizeHeaders(res.headers),
            body,
            async cancel(): Promise<void> {
              if (finished && cancelled) return;
              cancelled = true;
              teardown();
              try {
                await body.cancel();
              } catch {
                /* ignore */
              }
            },
          });
        },
      );

      init.signal.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        req.setTimeout(options.timeoutMs, () => {
          const err = new Error("socket timeout");
          err.name = "TimeoutError";
          teardown(err);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
      req.on("error", (err) => {
        teardown();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
}

/** Default raw Node transport (one request per invocation, no timeout of its own). */
export const nodeHttpTransport: TransportFn = createNodeHttpTransport();

/**
 * Node single-pass body decoder for the shared fetcher: identity passthrough,
 * gzip via Gunzip, deflate (zlib) via Inflate, HTTP "br" via Brotli.
 * Bridging web <-> node streams preserves backpressure and cancellation.
 */
export function createNodeBodyDecoder(): BodyDecoder {
  return (source, encoding) => {
    const enc = encoding.trim().toLowerCase();
    if (enc === "" || enc === "identity") return source;
    const transform =
      enc === "gzip"
        ? createGunzip()
        : enc === "deflate"
          ? createInflate()
          : enc === "br"
            ? createBrotliDecompress()
            : null;
    if (!transform) throw new Error(`unsupported content-encoding: ${enc}`);
    // Interop cast: web stream types differ between DOM and node typings.
    const nodeSource = Readable.fromWeb(source as unknown as Parameters<typeof Readable.fromWeb>[0]);
    const decoded = nodeSource.pipe(transform);
    // pipe() does not forward source errors: forward them into the transform
    // so the web reader rejects instead of the process crashing on an
    // unhandled node 'error' event (e.g. compressed-cap throws upstream).
    nodeSource.on("error", (err: Error) => {
      transform.destroy(err);
    });
    return Readable.toWeb(decoded) as unknown as ReadableStream<Uint8Array>;
  };
}

/** Shared default Node body decoder instance. */
export const nodeBodyDecoder: BodyDecoder = createNodeBodyDecoder();
