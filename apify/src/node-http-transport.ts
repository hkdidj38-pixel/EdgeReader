/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Native Node.js 24 raw HTTP transport implementing the shared
 * TransportFn port from src/core/fetcher.ts. Exactly one request per invocation;
 * no redirect following, no implicit decompression, no cookie jar, no credential
 * forwarding. Response bodies are the raw encoded entity bytes, streamed with
 * pull-based backpressure; cancellation and AbortSignal destroy the request and
 * response deterministically.
 *
 * CONNECTION-TIME DESTINATION BINDING (S3): for each invocation the transport
 * resolves the hostname exactly once (through the injected lookup or
 * node:dns), validates EVERY returned address with the shared classifier
 * (core/url-policy classifyAddress; any blocked, malformed, empty, or failed
 * resolution rejects before any socket is opened), then dials a validated IP
 * directly — no second DNS lookup at connect time — while preserving the
 * original Host header and, for HTTPS, the original hostname as TLS SNI with
 * certificate verification always enabled (rejectUnauthorized: true).
 * Retries by the shared fetcher re-invoke this transport, so each attempt
 * re-resolves and re-validates; agent:false prevents any pooled connection
 * from bypassing checks. There is no unvalidated fallback path.
 *
 * BOUNDARY: URL canonicalization, SSRF prechecks, and robots remain the shared
 * fetcher/policy layers; this binding is the connect-time half of that policy,
 * not a substitute for it. Fixture tests inject a lookup/predicate to reach a
 * localhost server — production callers must use the defaults. This transport
 * does not by itself establish complete SSRF protection for arbitrary URLs.
 */

import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { BodyDecoder } from "../../src/core/body-codec";
import type { TransportFn, TransportHeaders, TransportResponse } from "../../src/core/fetcher";
import { classifyAddress } from "../../src/core/url-policy";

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
  /** Resolver used once per invocation (fixture injection point). Default: node:dns lookup, all addresses. */
  lookupFn?: (hostname: string) => Promise<string[]>;
  /** Address predicate applied to every resolved address. Default: shared classifyAddress (blocked = deny). */
  isAddressAllowed?: (address: string) => boolean;
}

function abortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function destinationDenied(reason: string): Error {
  const err = new Error(`destination denied: ${reason}`);
  err.name = "DestinationDeniedError";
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

async function defaultLookup(hostname: string): Promise<string[]> {
  const infos = await lookup(hostname, { all: true, verbatim: true });
  return infos.map((info) => info.address);
}

export function createNodeHttpTransport(options: NodeHttpTransportOptions = {}): TransportFn {
  const lookupFn = options.lookupFn ?? defaultLookup;
  const isAddressAllowed =
    options.isAddressAllowed ?? ((address: string) => classifyAddress(address) !== "blocked");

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

      const hostname = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
      const isLiteral = isIP(hostname) !== 0;

      let settled = false;
      let tornDown = false;
      let req: ReturnType<typeof httpRequest> | null = null;
      let responseCleanup: (() => void) | null = null;

      const teardown = (err?: Error): void => {
        if (tornDown) return;
        tornDown = true;
        init.signal.removeEventListener("abort", onAbort);
        responseCleanup?.();
        try {
          req?.destroy(err);
        } catch {
          /* ignore */
        }
      };
      const onAbort = (): void => {
        const err = abortError();
        if (req) {
          teardown(err);
        } else if (!settled) {
          // Abort during resolution: reject now; the async phase below sees the
          // aborted signal and dials nothing.
          settled = true;
          init.signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      };
      init.signal.addEventListener("abort", onAbort, { once: true });

      void (async (): Promise<void> => {
        try {
          // Resolve exactly once and validate every address before dialing.
          let addresses: string[];
          if (isLiteral) {
            addresses = [hostname];
          } else {
            addresses = await lookupFn(hostname);
          }
          if (init.signal.aborted || settled) return;
          if (!Array.isArray(addresses) || addresses.length === 0) {
            throw destinationDenied("empty resolution");
          }
          for (const address of addresses) {
            if (isIP(address) === 0 || !isAddressAllowed(address)) {
              throw destinationDenied(`address not allowed: ${address}`);
            }
          }

          const address = addresses[0] as string;
          const port = parsed.port !== "" ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
          const requestFn = parsed.protocol === "https:" ? httpsRequest : httpRequest;
          const reqOptions: RequestOptions = {
            protocol: parsed.protocol,
            hostname: address,
            port,
            path: `${parsed.pathname}${parsed.search}`,
            method: init.method,
            headers: { ...filterRequestHeaders(init.headers), Host: parsed.host },
            agent: false,
            family: isIP(address) === 6 ? 6 : 4,
            ...(parsed.protocol === "https:"
              ? {
                  // TLS hostname verification stays on; SNI carries the original
                  // name (skipped for IP literals, where it is meaningless).
                  servername: isLiteral ? undefined : hostname,
                  rejectUnauthorized: true,
                }
              : {}),
          };

          req = requestFn(reqOptions, (res) => {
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
          });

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
        } catch (err) {
          if (settled || init.signal.aborted) return;
          settled = true;
          init.signal.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      })();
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
