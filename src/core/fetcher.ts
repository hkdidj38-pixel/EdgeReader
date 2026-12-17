/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Shared
 * streaming HTTP(S) engine over a narrow raw-transport port (status, normalized
 * headers, encoded body, cancellation). Manual redirect handling, per-hop + total
 * timeouts, dual (compressed/decompressed) byte caps, single-pass decoding via
 * core/body-codec, content-type allowlisting, and character-encoding detection
 * live here so transports share one pipeline.
 *
 * Every hop is validated through core/url-policy + security/ssrf before a connection
 * is made. Robots fetches use mode "robots" so no recursive robots check occurs.
 */

import { type SsrfDecision, ssrfCheck } from "../security/ssrf";
import { type BodyDecoder, webBodyDecoder } from "./body-codec";
import { canonicalize, classifyAddress } from "./url-policy";

/**
 * Narrow raw-transport port: one request in, status + normalized headers +
 * encoded entity-body stream + explicit cancellation out. The transport must
 * NOT follow redirects, decompress, manage cookies, or forward credentials;
 * redirect policy, SSRF/robots checks, byte caps, and decoding stay here.
 * The default transport wraps web fetch(); the Node.js entrypoint injects
 * apify/src/node-http-transport.ts instead. Providing a transport does not
 * by itself establish connection-time destination enforcement (see S3).
 */
export interface TransportHeaders {
  get(name: string): string | null;
}

export interface TransportResponse {
  status: number;
  headers: TransportHeaders;
  /** Raw encoded entity bytes (after transfer framing, before content decoding). */
  body: ReadableStream<Uint8Array> | null;
  /** Idempotent deterministic cleanup: cancel body and release the connection. */
  cancel(): Promise<void> | void;
}

export interface TransportRequestInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

export type TransportFn = (url: string, init: TransportRequestInit) => Promise<TransportResponse>;

export type FetchMode = "page" | "robots";

export interface FetchLimits {
  maxRedirects: number;
  perHopTimeoutMs: number;
  totalTimeoutMs: number;
  maxCompressedBytes: number;
  maxDecompressedBytes: number;
}

export const DEFAULT_FETCH_LIMITS: FetchLimits = {
  maxRedirects: 5,
  perHopTimeoutMs: 5_000,
  totalTimeoutMs: 10_000,
  maxCompressedBytes: 2 * 1024 * 1024,
  maxDecompressedBytes: 3 * 1024 * 1024,
};

export type FetchErrorCode =
  | "INVALID_INPUT"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "UPSTREAM_FAILURE"
  | "TIMEOUT"
  | "RESOURCE_LIMIT_EXCEEDED"
  | "ROBOTS_DISALLOWED"
  | "ROBOTS_UNREACHABLE"
  | "RATE_LIMITED";

/**
 * Shared destination-policy verdict, evaluated by the fetcher AFTER
 * canonicalization + SSRF classification and BEFORE any network request for
 * that hop (initial destination and every redirect destination alike).
 * Denials are structured FetchFailures; a throwing policy fails closed.
 */
export interface DestinationVerdict {
  allowed: boolean;
  code?: FetchErrorCode;
  reason?: string;
}

export type DestinationPolicyFn = (
  canonicalUrl: URL,
  hop: number,
  mode: FetchMode,
) => Promise<DestinationVerdict>;

export interface FetchSuccess {
  ok: true;
  finalUrl: string;
  status: number;
  body: string;
  contentType: string;
  encodingDeclared: string | null;
  encodingUsed: string;
  redirectCount: number;
}

export interface FetchFailure {
  ok: false;
  code: FetchErrorCode;
  hopIndex: number;
  elapsedMs: number;
  reason?: string;
  retryAfterSec?: number;
}

export type FetchOutcome = FetchSuccess | FetchFailure;

export interface FetchOptions {
  /** Optional deadline shared with the caller and its policy checks. */
  signal?: AbortSignal;
  method?: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
  mode?: FetchMode;
  limits?: Partial<FetchLimits>;
  fetchFn?: typeof fetch;
  /** Raw transport port; when set, it replaces fetchFn (one request per invocation). */
  transportFn?: TransportFn;
  /** Single-pass body decoder; defaults to the web DecompressionStream decoder. */
  decodeBody?: BodyDecoder;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  /**
   * Canonical destination policy (security/destination-policy). Invoked once per
   * hop before the transport request; skipped in "robots" mode so robots.txt
   * retrieval itself never recurses into policy evaluation.
   */
  destinationPolicy?: DestinationPolicyFn;
  /** Optional callback to validate redirect authority. Return false to reject cross-authority redirects. */
  onRedirect?: (currentUrl: string, location: string) => boolean;
  /**
   * Per-destination-host rate check (security/rate-limit checkHost), invoked
   * once per page-mode hop with the canonical (dot-stripped, lowercased) host
   * AFTER canonicalization + SSRF classification and BEFORE the destination
   * policy / network request. Denial -> RATE_LIMITED. Skipped in robots mode:
   * robots retrieval is cached per origin and is the policy's own fetch path,
   * so counting it would double-count the same destination.
   */
  hostRateCheck?: (host: string) => { allowed: boolean; retryAfterSec: number };
  /**
   * Deployment-level single-label-host allowance (config), threaded into
   * every per-hop canonicalization so the fetcher cannot silently
   * re-reject hosts the pipeline canonicalizer accepted. Default false.
   */
  allowSingleLabelHosts?: boolean;
}

const PAGE_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const ROBOTS_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain"]);
const SUPPORTED_ENCODINGS = new Set(["", "identity", "gzip", "deflate", "br"]);

const FIXED_HEADERS: Record<string, string> = {
  "User-Agent": "EdgeReader/1.0 (+https://edgereader.example/operator)",
  Accept: "text/html,application/xhtml+xml",
  "Accept-Encoding": "gzip, deflate, br",
};

function contentTypeOf(res: TransportResponse): string {
  const raw = res.headers.get("content-type") ?? "";
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

function declaredCharset(res: TransportResponse): string | null {
  const raw = res.headers.get("content-type") ?? "";
  const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(raw);
  return m?.[1] ? m[1].toLowerCase() : null;
}

class ResourceLimitError extends Error {}

/**
 * Streams the response body, enforcing compressed and decompressed byte caps.
 * Compressed bytes are counted before decoding; decompressed bytes are the
 * actual decoded chunk byte lengths (never a re-encoding of decoded text).
 * Decoding runs exactly once via the injected decoder. Returns the decoded
 * text. Throws ResourceLimitError on cap breach; always releases the stream.
 */
/**
 * Text decoder for the declared charset: TextDecoder throws RangeError
 * for unsupported labels, in which case we fall back to UTF-8 (and report
 * UTF-8). The returned label is the decoder actually used, so metadata
 * never claims a charset the body was not decoded with.
 */
function makeTextDecoder(declaredCharset: string | null): { decoder: TextDecoder; label: string } {
  if (declaredCharset) {
    try {
      const decoder = new TextDecoder(declaredCharset);
      return { decoder, label: decoder.encoding };
    } catch {
      /* unsupported label: fall through to UTF-8 */
    }
  }
  return { decoder: new TextDecoder("utf-8"), label: "utf-8" };
}

async function consumeBody(
  res: TransportResponse,
  encoding: string,
  limits: FetchLimits,
  signal: AbortSignal,
  decodeBody: BodyDecoder = webBodyDecoder,
  declaredCharset: string | null = null,
): Promise<{ text: string; compressed: number; decompressed: number; encodingUsed: string }> {
  if (!res.body)
    return {
      text: "",
      compressed: 0,
      decompressed: 0,
      encodingUsed: makeTextDecoder(declaredCharset).label,
    };
  let compressed = 0;
  const counting = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        compressed += chunk.byteLength;
        if (compressed > limits.maxCompressedBytes) throw new ResourceLimitError("compressed");
        controller.enqueue(chunk);
      },
    }),
  );
  const source = decodeBody(counting, encoding);
  const reader = source.getReader();
  const { decoder, label: encodingUsed } = makeTextDecoder(declaredCharset);
  let decompressed = 0;
  let text = "";
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      decompressed += value.byteLength;
      if (decompressed > limits.maxDecompressedBytes) throw new ResourceLimitError("decompressed");
      const decoded = decoder.decode(value, { stream: true });
      text += decoded;
      if (text.length > limits.maxDecompressedBytes) throw new ResourceLimitError("decompressed");
    }
    text += decoder.decode();
    return { text, compressed, decompressed, encodingUsed };
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      await counting.cancel();
    } catch {
      /* ignore */
    }
    try {
      await res.cancel();
    } catch {
      /* ignore */
    }
  }
}

/** Adapt a web fetch Response to the raw transport port (body stays encoded). */
function responseToTransport(res: Response): TransportResponse {
  let cancelled = false;
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    async cancel(): Promise<void> {
      if (cancelled) return;
      cancelled = true;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    },
  };
}

function isIpLiteral(hostname: string): boolean {
  return (
    classifyAddress(hostname) !== "public" ||
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
    hostname.includes(":")
  );
}

export async function fetchPage(input: string, options: FetchOptions = {}): Promise<FetchOutcome> {
  const started = Date.now();
  const limits: FetchLimits = { ...DEFAULT_FETCH_LIMITS, ...options.limits };
  const mode: FetchMode = options.mode ?? "page";
  const method = options.method ?? "GET";
  const fetchFn = options.fetchFn ?? fetch;
  const ssrfCheckFn =
    options.ssrfCheckFn ??
    (async (hostname: string, hop: number): Promise<SsrfDecision> =>
      isIpLiteral(hostname)
        ? { decision: "allow", reason: "IP_LITERAL", resolved: [hostname] }
        : ssrfCheck(hostname, undefined, hop));

  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort();
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) onExternalAbort();
  let timedOutBy: "perHop" | "total" | null = null;
  const totalTimer = setTimeout(() => {
    timedOutBy = "total";
    controller.abort();
  }, limits.totalTimeoutMs);
  let perHopTimer: ReturnType<typeof setTimeout> | null = null;

  const fail = (code: FetchErrorCode, hopIndex: number, reason?: string): FetchFailure => ({
    ok: false,
    code,
    hopIndex,
    elapsedMs: Date.now() - started,
    ...(reason ? { reason } : {}),
  });

  // Race a pre-network await (SSRF check, destination policy) against the
  // total deadline: those awaits were previously unbounded by
  // totalTimeoutMs (the abort was only noticed after they returned), so a
  // slow policy/robots evaluation silently exceeded the advertised total.
  const raceDeadline = async <T>(p: Promise<T>): Promise<T> => {
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new DOMException("aborted", "AbortError"));
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([p, aborted]);
    } finally {
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    }
  };

  try {
    let currentUrl = input;
    // Redirect handling may downgrade POST to GET (301/302/303); method and
    // body are therefore mutable per-hop state, never replayed blindly.
    let currentMethod: "GET" | "POST" = method;
    let currentBody: string | undefined = options.body;
    let redirectCount = 0;
    for (let hop = 0; ; hop++) {
      if (controller.signal.aborted) {
        return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
      }
      const canonical = canonicalize(currentUrl, options.allowSingleLabelHosts ?? false);
      if (canonical.error || !canonical.url) return fail("INVALID_INPUT", hop);
      const url = canonical.url;

      // SSRF precheck (skipped for IP literals which are classified above/inline).
      if (!isIpLiteral(url.hostname)) {
        let decision: SsrfDecision;
        try {
          decision = await raceDeadline(ssrfCheckFn(url.hostname, hop));
        } catch {
          if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
          return fail("INVALID_INPUT", hop, "ssrf:error");
        }
        if (decision.decision !== "allow") {
          return fail("INVALID_INPUT", hop, `ssrf:${decision.reason}`);
        }
      } else if (classifyAddress(url.hostname) === "blocked") {
        return fail("INVALID_INPUT", hop, "ssrf:blocked-literal");
      }

      // Per-host rate limit: one hit per page-mode hop against the canonical
      // host, before any policy/network work for that hop. Robots-mode exempt
      // (see FetchOptions.hostRateCheck).
      if (mode !== "robots" && options.hostRateCheck) {
        let decision: { allowed: boolean; retryAfterSec: number };
        try {
          decision = options.hostRateCheck(url.hostname.toLowerCase());
        } catch {
          return fail("RATE_LIMITED", hop, "host-rate-error");
        }
        if (!decision.allowed) {
          return {
            ...fail("RATE_LIMITED", hop, "host-rate-limited"),
            retryAfterSec: decision.retryAfterSec,
          };
        }
      }

      // Shared destination policy gate: after canonicalization + SSRF, before
      // this hop's network request. Robots-mode retrieval is exempt (it is the
      // policy's own bounded fetch path and must not recurse).
      if (mode !== "robots" && options.destinationPolicy) {
        let verdict: DestinationVerdict;
        try {
          verdict = await raceDeadline(options.destinationPolicy(url, hop, mode));
        } catch {
          if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
          return fail("INVALID_INPUT", hop, "policy-error");
        }
        if (!verdict.allowed) {
          return fail(verdict.code ?? "INVALID_INPUT", hop, verdict.reason ?? "policy-denied");
        }
        if (controller.signal.aborted) {
          return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
        }
      }

      perHopTimer = setTimeout(() => {
        timedOutBy = "perHop";
        controller.abort();
      }, limits.perHopTimeoutMs);

      let res: TransportResponse;
      // Caller headers are a footgun, not a feature: credential headers are
      // dropped on every path and fixed headers always win over caller
      // values (the Node transport additionally allowlists). No production
      // caller passes headers; this pins that invariant at the fetcher.
      const filteredHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.headers ?? {})) {
        const lk = k.toLowerCase();
        if (lk === "authorization" || lk === "cookie" || lk === "proxy-authorization") continue;
        filteredHeaders[k] = v;
      }
      const callerContentType = Object.entries(filteredHeaders).find(
        ([k]) => k.toLowerCase() === "content-type",
      )?.[1];
      const requestHeaders: Record<string, string> = { ...filteredHeaders, ...FIXED_HEADERS };
      if (currentMethod === "POST") {
        requestHeaders["Content-Type"] = callerContentType ?? "application/x-www-form-urlencoded";
      }
      const doRequest = async (): Promise<TransportResponse> => {
        if (options.transportFn) {
          return options.transportFn(url.toString(), {
            method: currentMethod,
            headers: requestHeaders,
            ...(currentMethod === "POST" ? { body: currentBody ?? "" } : {}),
            signal: controller.signal,
          });
        }
        const baseInit: RequestInit = {
          method: currentMethod,
          headers: requestHeaders,
          redirect: "manual",
          signal: controller.signal,
        };
        if (currentMethod === "POST") baseInit.body = currentBody ?? "";
        return responseToTransport(await fetchFn(url.toString(), baseInit));
      };
      try {
        res = await doRequest();
      } catch (_err) {
        if (perHopTimer) clearTimeout(perHopTimer);
        if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
        // one bounded retry for idempotent GET on transient network error;
        // the SSRF precheck is re-run so DNS cannot rebind between attempts
        if (currentMethod === "GET" && hop === 0) {
          if (!isIpLiteral(url.hostname)) {
            let reDecision: SsrfDecision;
            try {
              reDecision = await raceDeadline(ssrfCheckFn(url.hostname, hop));
            } catch {
              if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
              return fail("UPSTREAM_FAILURE", hop, "network");
            }
            if (reDecision.decision !== "allow") {
              return fail("INVALID_INPUT", hop, `ssrf:${reDecision.reason}`);
            }
          }
          perHopTimer = setTimeout(() => {
            timedOutBy = "perHop";
            controller.abort();
          }, limits.perHopTimeoutMs);
          try {
            res = await doRequest();
          } catch {
            return fail("UPSTREAM_FAILURE", hop, "network");
          }
        } else {
          return fail("UPSTREAM_FAILURE", hop, "network");
        }
      }
      // Per-hop timer intentionally stays armed through body consumption
      // (cleared on redirect/error exits and in the outer finally): a slow
      // body must be bounded by the per-hop deadline, not only by total.

      if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");

      // Redirect handling (manual).
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        try {
          await res.cancel();
        } catch {
          /* ignore */
        }
        if (!location) return fail("UPSTREAM_FAILURE", hop, "missing-location");
        if (redirectCount >= limits.maxRedirects) {
          return fail("RESOURCE_LIMIT_EXCEEDED", hop, "too-many-redirects");
        }
        // Cross-authority redirect validation (for robots.txt)
        if (options.onRedirect && !options.onRedirect(currentUrl, location)) {
          return fail("UPSTREAM_FAILURE", hop, "cross-authority-redirect");
        }
        // POST redirect safety: an authorization token binds one exact
        // origin; the fetcher must never replay the body elsewhere.
        // 301/302/303 downgrade POST to GET (body dropped); 307/308 keep
        // method+body only same-origin; https->http POST is always denied.
        const nextUrl = new URL(location, url);
        if (currentMethod === "POST") {
          if (url.protocol === "https:" && nextUrl.protocol === "http:") {
            return fail("UPSTREAM_FAILURE", hop, "post-downgrade-redirect");
          }
          if (res.status === 301 || res.status === 302 || res.status === 303) {
            currentMethod = "GET";
            currentBody = undefined;
          } else if ((res.status === 307 || res.status === 308) && nextUrl.origin !== url.origin) {
            return fail("UPSTREAM_FAILURE", hop, "post-cross-origin-redirect");
          }
        }
        if (perHopTimer) clearTimeout(perHopTimer);
        redirectCount++;
        currentUrl = nextUrl.toString();
        continue;
      }

      // Content-type validation before body download.
      const ctype = contentTypeOf(res);

      if (res.status >= 500 || (res.status >= 400 && mode === "page")) {
        try {
          await res.cancel();
        } catch {
          /* ignore */
        }
        return fail("UPSTREAM_FAILURE", hop, `status-${res.status}`);
      }

      // A robots 4xx means no rules are available. Its body is never consumed.
      if (res.status >= 400 && mode === "robots") {
        try {
          await res.cancel();
        } catch {
          /* ignore */
        }
        return {
          ok: true,
          finalUrl: url.toString(),
          status: res.status,
          body: "",
          contentType: ctype,
          encodingDeclared: null,
          encodingUsed: "utf-8",
          redirectCount,
        };
      }

      const allowed = mode === "robots" ? ROBOTS_CONTENT_TYPES : PAGE_CONTENT_TYPES;
      if (!allowed.has(ctype)) {
        try {
          await res.cancel();
        } catch {
          /* ignore */
        }
        return fail("UNSUPPORTED_CONTENT_TYPE", hop, ctype || "missing");
      }

      const encodingHeader = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
      if (!SUPPORTED_ENCODINGS.has(encodingHeader)) {
        try {
          await res.cancel();
        } catch {
          /* ignore */
        }
        return fail("UPSTREAM_FAILURE", hop, "bad-encoding");
      }

      let consumed: {
        text: string;
        compressed: number;
        decompressed: number;
        encodingUsed: string;
      };
      try {
        consumed = await consumeBody(
          res,
          encodingHeader,
          limits,
          controller.signal,
          options.decodeBody ?? webBodyDecoder,
          declaredCharset(res),
        );
      } catch (err) {
        if (err instanceof ResourceLimitError)
          return fail("RESOURCE_LIMIT_EXCEEDED", hop, String(err.message));
        if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
        return fail("UPSTREAM_FAILURE", hop, "decode");
      }

      const declared = declaredCharset(res);
      const bom = consumed.text.charCodeAt(0) === 0xfeff ? "utf-8" : null;
      // Report the decoder actually used (declared charset when supported,
      // else UTF-8) — never echo a declared charset we did not decode with.
      const encodingUsed = consumed.encodingUsed;
      const body = bom ? consumed.text.slice(1) : consumed.text;
      return {
        ok: true,
        finalUrl: url.toString(),
        status: res.status,
        body: body.replace(/\r\n/g, "\n").replace(/\r/g, "\n"),
        contentType: ctype,
        encodingDeclared: declared,
        encodingUsed,
        redirectCount,
      };
    }
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (perHopTimer) clearTimeout(perHopTimer);
  }
}
