/**
 * Responsibility: The ONLY module that calls fetch(). Streaming HTTP(S) fetch engine with a
 * manual redirect loop (max 5 hops), per-hop + total AbortController timeouts, a streaming
 * decompressed-size cap (3 MiB), an advisory Content-Length compressed cap (2 MiB, best-effort),
 * content-type allowlist, Content-Encoding validation, per-hop url-policy + SSRF re-validation,
 * robots enforcement on every authority change, and encoding sniffing
 * (HTTP charset -> meta charset -> BOM -> utf-8). Never `res.text()`.
 *
 * Compressed-cap note (AGENT.md §8.3): Cloudflare Workers' fetch() auto-decompresses gzip/br/
 * deflate and strips Content-Encoding before we ever see the body. The bytes delivered by
 * `res.body.getReader()` are therefore DECOMPRESSED bytes, so a single stream counter cannot
 * measure the compressed wire size. We consequently (option B):
 *   1. enforce the decompressed 3 MiB cap directly on the stream (real, exact);
 *   2. treat Content-Length as an advisory compressed cap checked before the body is read;
 *   3. document the compressed 2 MiB cap as best-effort.
 * A Content-Encoding header that survives to this layer means the runtime did NOT decompress
 * (e.g. an injected Response in tests); we reject it as UPSTREAM_FAILURE rather than pretend to
 * count two streams from one.
 */

import { fetchRobots, type RobotsCache, type RobotsResult } from "../security/robots";
import { type SsrfDecision, ssrfCheck } from "../security/ssrf";
import { canonicalize } from "./url-policy";

const COMPRESSED_ADVISORY_CAP = 2 * 1024 * 1024; // 2 MiB, best-effort via Content-Length
const DECOMPRESSED_CAP = 3 * 1024 * 1024; // 3 MiB decoded, enforced exactly while streaming
const MAX_REDIRECTS = 5;
const PER_HOP_TIMEOUT_MS = 5000;
const TOTAL_TIMEOUT_MS = 10000;
const SNIFF_BYTES = 4096;
const MAX_URL_LENGTH = 8192;

const ALLOWED_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"]);
// Workers strips Content-Encoding after decompressing, so only an empty value should reach us.
// "identity" is tolerated for injected test Responses even though RFC 7231 removed it as a
// registered content-coding. Real traffic reaches us with an empty header after Workers
// auto-decompresses.
const ALLOWED_ENCODINGS = new Set(["", "identity"]);

const FETCH_HEADERS: Record<string, string> = {
  Accept: "text/html,application/xhtml+xml",
  "Accept-Encoding": "gzip, deflate, br",
  "User-Agent": "EdgeReader/1.0 (+https://edge-reader.example/)",
};

export interface FetchResult {
  html: string;
  finalUrl: string;
  status: number;
  encodingDeclared: string | null;
  encodingUsed: string;
  redirectCount: number;
  robotsStatus: string;
}

export interface FetchError {
  error: {
    code: string;
    message?: string;
    hop_index?: number;
    elapsed_ms?: number;
    details?: Record<string, unknown>;
  };
}

export type RobotsFn = (origin: string, path: string) => Promise<RobotsResult>;
export type SsrfFn = (hostname: string, hop?: number) => Promise<SsrfDecision>;

export interface FetchOptions {
  robots?: RobotsFn;
  ssrf?: SsrfFn;
  robotsCache?: RobotsCache;
  robotsPolicy?: string;
  maxRedirects?: number;
  perHopTimeoutMs?: number;
  totalTimeoutMs?: number;
  compressedCap?: number;
  decompressedCap?: number;
  now?: () => number;
  /** Upstream method (§8.3): GET for open/navigation; POST only via the authorized act flow. */
  method?: "GET" | "POST";
  /** URL-encoded body for authorized POST navigation (bounded; never retried). */
  body?: string;
  /** Deployment egress policy applied to every hop (hostname allowlist). */
  egressCheck?: (hostname: string) => boolean;
}

/** Bound on the encoded POST body (fields are capped by the action-map limits upstream). */
const MAX_POST_BODY_LENGTH = 64 * 1024;

class LimitError extends Error {
  constructor() {
    super("limit exceeded");
    this.name = "LimitError";
  }
}

function err(
  code: string,
  message: string,
  extra?: {
    hop_index?: number;
    elapsed_ms?: number;
    details?: Record<string, unknown> | undefined;
  },
): FetchError {
  const error: FetchError["error"] = { code, message };
  if (extra?.hop_index !== undefined) error.hop_index = extra.hop_index;
  if (extra?.elapsed_ms !== undefined) error.elapsed_ms = extra.elapsed_ms;
  if (extra?.details !== undefined) error.details = extra.details;
  return { error };
}

function originOf(url: URL): string {
  return url.origin;
}

/** Cancel an unread response body so the connection is never leaked on early exits. */
function cancelBody(res: Response): void {
  if (res.body !== null) {
    void res.body.cancel().catch(() => undefined);
  }
}

/** Early-exit helper: cancel the body (when present) and build the error envelope. */
function fail(
  res: Response | null,
  code: string,
  message: string,
  extra?: {
    hop_index?: number;
    elapsed_ms?: number;
    details?: Record<string, unknown> | undefined;
  },
): FetchError {
  if (res !== null) cancelBody(res);
  return err(code, message, extra);
}

function baseContentType(header: string | null): string {
  if (!header) return "";
  const semi = header.indexOf(";");
  return (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
}

function charsetFromContentType(header: string | null): string | null {
  if (!header) return null;
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(header);
  return match?.[1]?.toLowerCase() ?? null;
}

function detectBom(bytes: Uint8Array): { charset: string; length: number } | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { charset: "utf-8", length: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { charset: "utf-16le", length: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { charset: "utf-16be", length: 2 };
  }
  return null;
}

function detectMetaCharset(bytes: Uint8Array): string | null {
  // Search the first 4 KB as latin1 so byte offsets map 1:1 to characters.
  let ascii = "";
  const end = Math.min(bytes.length, SNIFF_BYTES);
  // ?? 0 required by noUncheckedIndexedAccess (tsconfig §2.14).
  for (let i = 0; i < end; i++) ascii += String.fromCharCode(bytes[i] ?? 0);
  const charsetAttr = /<meta[^>]+charset\s*=\s*["']?([^"'\s/>;]+)/i.exec(ascii);
  if (charsetAttr?.[1]) return charsetAttr[1].toLowerCase();
  const contentAttr = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i.exec(ascii);
  if (contentAttr?.[1]) return contentAttr[1].toLowerCase();
  return null;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function fetchPage(
  input: string,
  fetchFn: typeof fetch = fetch,
  options: FetchOptions = {},
): Promise<FetchResult | FetchError> {
  const now = options.now ?? Date.now;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const perHopTimeoutMs = options.perHopTimeoutMs ?? PER_HOP_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const compressedCap = options.compressedCap ?? COMPRESSED_ADVISORY_CAP;
  const decompressedCap = options.decompressedCap ?? DECOMPRESSED_CAP;
  const robotsPolicy = options.robotsPolicy ?? "fail_closed";
  const method: "GET" | "POST" = options.method ?? "GET";
  const body = options.body;
  const ssrf: SsrfFn = options.ssrf ?? ((host, hop) => ssrfCheck(host, undefined, hop ?? 0));
  const egressOk = options.egressCheck ?? (() => true);
  if (method === "POST" && body !== undefined && body.length > MAX_POST_BODY_LENGTH) {
    return err("RESOURCE_LIMIT_EXCEEDED", "POST body exceeds limit");
  }

  if (input.length > MAX_URL_LENGTH) {
    return err("RESOURCE_LIMIT_EXCEEDED", "URL exceeds maximum length");
  }

  const first = canonicalize(input);
  if (first.error || !first.url) {
    return err("INVALID_INPUT", first.error?.message ?? "Invalid URL");
  }

  const robots: RobotsFn =
    options.robots ??
    ((origin, path) =>
      fetchRobots(
        origin,
        fetchFn,
        (host) => ssrf(host, 0),
        { robotsPolicy },
        options.robotsCache ?? null,
        path,
      ));

  const totalStart = now();
  let totalExceeded = false;
  let activeController: AbortController | null = null;
  const totalTimer = setTimeout(() => {
    totalExceeded = true;
    activeController?.abort();
  }, totalTimeoutMs);

  const elapsed = (): number => now() - totalStart;
  const timeoutError = (hopIndex: number): FetchError =>
    err("TIMEOUT", "Upstream request timed out", { hop_index: hopIndex, elapsed_ms: elapsed() });

  try {
    let currentUrl = first.url;
    let redirectCount = 0;
    let lastRobotsStatus = "ok";
    let lastOrigin: string | null = null;

    for (let hop = 0; ; hop++) {
      if (elapsed() > totalTimeoutMs) return timeoutError(hop);

      // Re-run url-policy + egress policy on every hop (redirect targets included).
      const policy = canonicalize(currentUrl.toString());
      if (policy.error || !policy.url) {
        return err("INVALID_INPUT", policy.error?.message ?? "Invalid URL", { hop_index: hop });
      }
      currentUrl = policy.url;

      // Re-run SSRF on every hop.
      const ssrfDecision = await ssrf(currentUrl.hostname, hop);
      if (ssrfDecision.decision !== "allow") {
        return err("INVALID_INPUT", "Host is not allowed", {
          hop_index: hop,
          details: { ssrf_reason: ssrfDecision.reason },
        });
      }

      // Re-run the egress policy on every hop.
      if (!egressOk(currentUrl.hostname)) {
        return err("INVALID_INPUT", "Host is not allowed by the egress policy", { hop_index: hop });
      }

      // Robots: enforce on the initial authority and on every authority change.
      const origin = originOf(currentUrl);
      if (origin !== lastOrigin) {
        const robotsResult = await robots(origin, `${currentUrl.pathname}${currentUrl.search}`);
        lastRobotsStatus = robotsResult.status;
        if (robotsResult.status === "unreachable") {
          return err("ROBOTS_UNREACHABLE", "robots.txt is unreachable", { hop_index: hop });
        }
        if (!robotsResult.allowed) {
          return err("ROBOTS_DISALLOWED", "robots.txt disallows this path", {
            hop_index: hop,
            details: {
              robots_status: robotsResult.status,
              ...(robotsResult.matchedRule !== undefined
                ? { matched_rule: robotsResult.matchedRule }
                : {}),
            },
          });
        }
        lastOrigin = origin;
      }

      const hopResponse = await performHop(fetchFn, currentUrl, hop, {
        perHopTimeoutMs,
        controllerRef: (c) => {
          activeController = c;
        },
        isTotalExceeded: () => totalExceeded,
        now,
        totalStart,
        method,
        ...(body !== undefined ? { body } : {}),
      });

      if ("error" in hopResponse) {
        if (hopResponse.error.code === "TIMEOUT") {
          return timeoutError(hop);
        }
        return hopResponse;
      }

      const { res } = hopResponse;

      // Redirect handling (manual, bounded).
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) {
          return fail(res, "UPSTREAM_FAILURE", "Redirect without Location header", {
            hop_index: hop,
          });
        }
        if (redirectCount >= maxRedirects) {
          return fail(res, "RESOURCE_LIMIT_EXCEEDED", "Too many redirects", {
            hop_index: hop,
            details: { redirects: redirectCount },
          });
        }
        let next: URL;
        try {
          next = new URL(location, currentUrl);
        } catch {
          return fail(res, "INVALID_INPUT", "Invalid redirect target", { hop_index: hop });
        }
        cancelBody(res);
        redirectCount++;
        currentUrl = next;
        continue;
      }

      if (res.status >= 500) {
        return fail(res, "UPSTREAM_FAILURE", "Upstream server error", {
          hop_index: hop,
          details: { status: res.status },
        });
      }

      // Content-type allowlist: checked after headers, before any body read.
      const contentType = res.headers.get("content-type");
      if (res.body !== null && !ALLOWED_CONTENT_TYPES.has(baseContentType(contentType))) {
        return fail(res, "UNSUPPORTED_CONTENT_TYPE", "Unsupported content type", {
          hop_index: hop,
          details: { content_type: baseContentType(contentType) },
        });
      }

      if (res.status >= 400 || res.body === null) {
        cancelBody(res);
        return {
          html: "",
          finalUrl: currentUrl.toString(),
          status: res.status,
          encodingDeclared: null,
          encodingUsed: "utf-8",
          redirectCount,
          robotsStatus: lastRobotsStatus,
        };
      }

      // Content-Encoding validation. Workers auto-decompresses and strips this header; a value
      // here means the body is still compressed (e.g. injected Response) and we cannot count it.
      const encodingHeader = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
      if (!ALLOWED_ENCODINGS.has(encodingHeader)) {
        return fail(res, "UPSTREAM_FAILURE", "Unexpected content encoding", {
          hop_index: hop,
          details: { content_encoding: encodingHeader },
        });
      }

      // Advisory compressed cap. Bypassed when Transfer-Encoding: chunked
      // is used (no Content-Length header). The 3 MiB decompressed cap is
      // the real guard and applies to all transfers.
      const lengthHeader = res.headers.get("content-length");
      if (lengthHeader !== null) {
        const declaredLength = Number(lengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > compressedCap) {
          return fail(
            res,
            "RESOURCE_LIMIT_EXCEEDED",
            "Upstream Content-Length exceeds compressed cap",
            {
              hop_index: hop,
              details: { content_length: declaredLength, compressed_cap: compressedCap },
            },
          );
        }
      }

      const readResult = await readBody(res, decompressedCap);
      if ("error" in readResult) {
        if (readResult.error.code === "RESOURCE_LIMIT_EXCEEDED") {
          return err("RESOURCE_LIMIT_EXCEEDED", "Response exceeds size limit", {
            hop_index: hop,
            details: readResult.error.details,
          });
        }
        return err("UPSTREAM_FAILURE", "Failed to decode upstream body", { hop_index: hop });
      }

      const sniff = resolveEncoding(readResult.bytes, contentType);
      const decoded = decodeHtml(readResult.bytes, sniff.used, sniff.bomLength);
      return {
        html: decoded.text,
        finalUrl: currentUrl.toString(),
        status: res.status,
        encodingDeclared: sniff.declared,
        encodingUsed: decoded.used,
        redirectCount,
        robotsStatus: lastRobotsStatus,
      };
    }
  } finally {
    clearTimeout(totalTimer);
    activeController = null;
  }
}

interface HopOptions {
  perHopTimeoutMs: number;
  controllerRef: (controller: AbortController) => void;
  isTotalExceeded: () => boolean;
  now: () => number;
  totalStart: number;
  method: "GET" | "POST";
  body?: string;
}

interface HopOk {
  res: Response;
  hopIndex: number;
}

async function performHop(
  fetchFn: typeof fetch,
  url: URL,
  hop: number,
  options: HopOptions,
): Promise<HopOk | FetchError> {
  let lastNetworkError = false;
  // Retry at most once on network error / 502 / 503 / 504 (idempotent GET only).
  // 500 not retried per §8.3: persistent app errors, retrying amplifies outages.
  // Only 502/503/504 are transient gateway signals. POST is NEVER retried (§8.3).
  const maxAttempts = options.method === "POST" ? 1 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    options.controllerRef(controller);
    let perHopExceeded = false;
    const hopTimer = setTimeout(() => {
      perHopExceeded = true;
      controller.abort();
    }, options.perHopTimeoutMs);

    const headers: Record<string, string> = { ...FETCH_HEADERS };
    if (options.method === "POST") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    try {
      const res = await fetchFn(url.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers,
        ...(options.method === "POST" && options.body !== undefined
          ? { method: "POST", body: options.body }
          : {}),
      });
      clearTimeout(hopTimer);
      if (
        (res.status === 502 || res.status === 503 || res.status === 504) &&
        attempt === 0 &&
        options.method !== "POST"
      ) {
        lastNetworkError = false;
        continue;
      }
      return { res, hopIndex: hop };
    } catch {
      clearTimeout(hopTimer);
      if (options.isTotalExceeded()) {
        return err("TIMEOUT", "Total timeout exceeded", { hop_index: hop });
      }
      if (perHopExceeded) {
        return err("TIMEOUT", "Per-hop timeout exceeded", { hop_index: hop });
      }
      lastNetworkError = true;
      if (attempt === 0) continue;
    }
  }
  if (lastNetworkError) {
    return err("UPSTREAM_FAILURE", "Network error contacting upstream", { hop_index: hop });
  }
  return err("UPSTREAM_FAILURE", "Upstream request failed", { hop_index: hop });
}

interface BodyOk {
  bytes: Uint8Array;
  decompressed: number;
}

/**
 * Stream the (already-decompressed, per the module note) response body, counting decompressed
 * bytes and enforcing the 3 MiB cap exactly. Never buffers more than the cap.
 */
async function readBody(res: Response, decompressedCap: number): Promise<BodyOk | FetchError> {
  const raw = res.body;
  if (raw === null) return { bytes: new Uint8Array(0), decompressed: 0 };

  const reader = raw.getReader();
  const chunks: Uint8Array[] = [];
  let decompressed = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        decompressed += value.byteLength;
        if (decompressed > decompressedCap) {
          throw new LimitError();
        }
        chunks.push(value);
      }
    }
  } catch (cause) {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel failures
    }
    if (cause instanceof LimitError) {
      return err("RESOURCE_LIMIT_EXCEEDED", "Response exceeds size limit", {
        details: { decompressed_cap: decompressedCap },
      });
    }
    return err("UPSTREAM_FAILURE", "Failed to read upstream body");
  }
  return { bytes: concatChunks(chunks, decompressed), decompressed };
}

interface ResolvedEncoding {
  declared: string | null;
  used: string;
  bomLength: number;
}

function resolveEncoding(bytes: Uint8Array, contentType: string | null): ResolvedEncoding {
  const bom = detectBom(bytes);
  if (bom) {
    return { declared: bom.charset, used: bom.charset, bomLength: bom.length };
  }
  const httpCharset = charsetFromContentType(contentType);
  if (httpCharset) {
    return { declared: httpCharset, used: httpCharset, bomLength: 0 };
  }
  const metaCharset = detectMetaCharset(bytes);
  if (metaCharset) {
    return { declared: metaCharset, used: metaCharset, bomLength: 0 };
  }
  return { declared: null, used: "utf-8", bomLength: 0 };
}

function decodeHtml(
  bytes: Uint8Array,
  charset: string,
  bomLength: number,
): { text: string; used: string } {
  const body = bomLength > 0 ? bytes.subarray(bomLength) : bytes;
  let decoder: TextDecoder;
  let used = charset;
  try {
    decoder = new TextDecoder(charset, { fatal: false, ignoreBOM: false });
  } catch {
    used = "utf-8";
    decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  }
  const text = decoder.decode(body).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return { text, used };
}
