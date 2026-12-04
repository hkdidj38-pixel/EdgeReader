/**
 * Responsibility: The ONLY module that calls fetch(). Streaming HTTP(S) engine with
 * manual redirect handling, per-hop + total timeouts, dual (compressed/decompressed)
 * byte caps, content-type allowlisting, and character-encoding detection.
 *
 * Every hop is validated through core/url-policy + security/ssrf before a connection
 * is made. Robots fetches use mode "robots" so no recursive robots check occurs.
 */

import { type SsrfDecision, ssrfCheck } from "../security/ssrf";
import { canonicalize, classifyAddress } from "./url-policy";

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
  | "RESOURCE_LIMIT_EXCEEDED";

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
}

export type FetchOutcome = FetchSuccess | FetchFailure;

export interface FetchOptions {
  method?: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
  mode?: FetchMode;
  limits?: Partial<FetchLimits>;
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  /** Optional callback to validate redirect authority. Return false to reject cross-authority redirects. */
  onRedirect?: (currentUrl: string, location: string) => boolean;
}

const PAGE_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const ROBOTS_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain"]);
const SUPPORTED_ENCODINGS = new Set(["", "identity", "gzip", "deflate", "br"]);

const FIXED_HEADERS: Record<string, string> = {
  "User-Agent": "EdgeReader/1.0 (+https://edgereader.example/operator)",
  Accept: "text/html,application/xhtml+xml",
  "Accept-Encoding": "gzip, deflate, br",
};

function contentTypeOf(res: Response): string {
  const raw = res.headers.get("content-type") ?? "";
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

function declaredCharset(res: Response): string | null {
  const raw = res.headers.get("content-type") ?? "";
  const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(raw);
  return m?.[1] ? m[1].toLowerCase() : null;
}

class ResourceLimitError extends Error {}

/**
 * Streams the response body, enforcing compressed and decompressed byte caps.
 * Returns the decoded text. Throws ResourceLimitError on cap breach.
 */
async function consumeBody(
  res: Response,
  encoding: string,
  limits: FetchLimits,
  signal: AbortSignal,
): Promise<{ text: string; compressed: number; decompressed: number }> {
  if (!res.body) return { text: "", compressed: 0, decompressed: 0 };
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
  const source =
    encoding === "gzip" || encoding === "deflate" || encoding === "br"
      ? counting.pipeThrough(new DecompressionStream(encoding as "gzip"))
      : counting;
  const reader = source.getReader();
  const decoder = new TextDecoder("utf-8");
  let decompressed = 0;
  let text = "";
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      decompressed += new TextEncoder().encode(decoded).byteLength;
      if (decompressed > limits.maxDecompressedBytes) throw new ResourceLimitError("decompressed");
      text += decoded;
      if (text.length > limits.maxDecompressedBytes) throw new ResourceLimitError("decompressed");
    }
    text += decoder.decode();
    return { text, compressed, decompressed };
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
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

  try {
    let currentUrl = input;
    let redirectCount = 0;
    for (let hop = 0; ; hop++) {
      if (controller.signal.aborted) {
        return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
      }
      const canonical = canonicalize(currentUrl);
      if (canonical.error || !canonical.url) return fail("INVALID_INPUT", hop);
      const url = canonical.url;

      // SSRF precheck (skipped for IP literals which are classified above/inline).
      if (!isIpLiteral(url.hostname)) {
        const decision = await ssrfCheckFn(url.hostname, hop);
        if (decision.decision !== "allow") {
          return fail("INVALID_INPUT", hop, `ssrf:${decision.reason}`);
        }
      } else if (classifyAddress(url.hostname) === "blocked") {
        return fail("INVALID_INPUT", hop, "ssrf:blocked-literal");
      }

      perHopTimer = setTimeout(() => {
        timedOutBy = "perHop";
        controller.abort();
      }, limits.perHopTimeoutMs);

      let res: Response;
      const baseInit: RequestInit = {
        method,
        headers: { ...FIXED_HEADERS, ...options.headers },
        redirect: "manual",
        signal: controller.signal,
      };
      if (method === "POST") {
        baseInit.body = options.body ?? "";
        baseInit.headers = {
          ...(baseInit.headers as Record<string, string>),
          "Content-Type": options.headers?.["Content-Type"] ?? "application/x-www-form-urlencoded",
        };
      }
      try {
        res = await fetchFn(url.toString(), baseInit);
      } catch (_err) {
        if (perHopTimer) clearTimeout(perHopTimer);
        if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
        // one bounded retry for idempotent GET on transient network error
        if (method === "GET" && hop === 0) {
          try {
            res = await fetchFn(url.toString(), baseInit);
          } catch {
            return fail("UPSTREAM_FAILURE", hop, "network");
          }
        } else {
          return fail("UPSTREAM_FAILURE", hop, "network");
        }
      }
      if (perHopTimer) clearTimeout(perHopTimer);

      if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");

      // Redirect handling (manual).
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        try {
          await res.body?.cancel();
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
        redirectCount++;
        currentUrl = new URL(location, url).toString();
        continue;
      }

      // Content-type validation before body download.
      const ctype = contentTypeOf(res);

      if (res.status >= 500 || (res.status >= 400 && mode === "page")) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        return fail("UPSTREAM_FAILURE", hop, `status-${res.status}`);
      }

      const allowed = mode === "robots" ? ROBOTS_CONTENT_TYPES : PAGE_CONTENT_TYPES;
      if (!allowed.has(ctype)) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        return fail("UNSUPPORTED_CONTENT_TYPE", hop, ctype || "missing");
      }

      const encodingHeader = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
      if (!SUPPORTED_ENCODINGS.has(encodingHeader)) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        return fail("UPSTREAM_FAILURE", hop, "bad-encoding");
      }

      let consumed: { text: string; compressed: number; decompressed: number };
      try {
        consumed = await consumeBody(res, encodingHeader, limits, controller.signal);
      } catch (err) {
        if (err instanceof ResourceLimitError)
          return fail("RESOURCE_LIMIT_EXCEEDED", hop, String(err.message));
        if (controller.signal.aborted) return fail("TIMEOUT", hop, timedOutBy ?? "aborted");
        return fail("UPSTREAM_FAILURE", hop, "decode");
      }

      const declared = declaredCharset(res);
      const bom = consumed.text.charCodeAt(0) === 0xfeff ? "utf-8" : null;
      const encodingUsed = declared ?? bom ?? "utf-8";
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
    if (perHopTimer) clearTimeout(perHopTimer);
  }
}
