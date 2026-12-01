/**
 * Responsibility: The shared open pipeline (AGENT.md §Phase-4 of the master contract): URL
 * validation -> egress policy -> SSRF precheck -> fetcher (robots + per-hop revalidation) ->
 * single parse -> readability -> markdown -> metadata -> action map -> signed snapshot
 * persistence -> structured result. Both POST /v1/open and POST /v1/act (GET navigation and the
 * authorized POST flow) run through this one service; REST handlers stay thin. Never fetches
 * outside core/fetcher.ts and never touches SQL outside storage/snapshots.ts.
 */
import type { Config } from "../config";
import { buildActionMap } from "../core/action-map";
import { fetchPage, type SsrfFn } from "../core/fetcher";
import { toMarkdown } from "../core/markdown";
import { extractMetadata } from "../core/metadata";
import { parseHtml } from "../core/parser";
import { selectMain } from "../core/readability";
import { canonicalize } from "../core/url-policy";
import type { ApiFailure } from "../routes/errors";
import { wrapUntrusted } from "../security/prompt-boundary";
import { DEFAULT_RATE_LIMITER } from "../security/rate-limit";
import { DEFAULT_ROBOTS_CACHE, type RobotsCache } from "../security/robots";
import { ssrfCheck } from "../security/ssrf";
import { htmlMirrorOf, insertSnapshot, signSnapshotToken } from "../storage/snapshots";
import type { Limitation, Snapshot } from "../types";

export interface PipelineContext {
  config: Config;
  db: D1Database;
  principalHash: string;
  /** Injection points (production: global fetch / node:dns precheck / module robots cache). */
  fetchFn?: typeof fetch;
  ssrfFn?: SsrfFn;
  robotsCache?: RobotsCache;
  rateLimiter?: import("../security/rate-limit").RateLimiter;
}

export interface PipelineOk {
  snapshot: Snapshot;
  snapshot_token: string;
}

export type PipelineResult = PipelineOk | ApiFailure;

export interface PipelineOptions {
  /**
   * Method for the upstream request (§8.3: GET for open/navigation; POST only through the
   * authorized act flow). Never retried for POST (enforced in core/fetcher.ts).
   */
  method?: "GET" | "POST";
  /** URL-encoded body for authorized POST navigation. */
  body?: string;
}

/** Egress policy: hostname allowlist enforcement (EGRESS_MODE=allowlist + EGRESS_HOSTS). */
export function egressAllows(config: Config, hostname: string): boolean {
  if (config.egressMode === "public") return true;
  const lower = hostname.toLowerCase();
  return config.egressHosts.includes(lower);
}

function fetchErrorToApiFailure(error: {
  code: string;
  message?: string;
  details?: Record<string, unknown>;
}): ApiFailure {
  return {
    error: {
      code: error.code,
      message: error.message ?? "Fetch failed.",
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
}

/**
 * Run the full open pipeline against `targetUrl`. Every failure maps to the §9 taxonomy; the
 * caller only serializes. Fail closed at every security boundary (canonicalization, egress,
 * SSRF, robots, caps).
 */
export async function runOpenPipeline(
  ctx: PipelineContext,
  targetUrl: string,
  options: PipelineOptions = {},
): Promise<PipelineResult> {
  const { config } = ctx;

  // 1. Canonicalize — the SSRF choke point (rejects credentials, non-http(s) schemes,
  //    non-standard ports, blocked hosts, private IP literals).
  const canon = canonicalize(targetUrl, config.allowSingleLabelHosts);
  if (canon.error !== null || canon.url === null) {
    return { error: { code: "INVALID_INPUT", message: canon.error?.message ?? "Invalid URL." } };
  }
  const target = canon.url;

  // 2. Egress policy (deployment-level hostname allowlist; empty list in allowlist mode
  //    denies everything — documented fail-closed behavior).
  if (!egressAllows(config, target.hostname)) {
    return {
      error: {
        code: "INVALID_INPUT",
        message: "Target host is not allowed by the egress policy.",
        details: { egress_mode: config.egressMode },
      },
    };
  }

  // 2b. Per-target-host rate limit (deployment-level; 429 RATE_LIMITED, never disclosed in body).
  const limiter = ctx.rateLimiter ?? DEFAULT_RATE_LIMITER;
  const hostVerdict = limiter.checkTargetHost(target.hostname, Date.now());
  if (!hostVerdict.allowed) {
    return {
      error: {
        code: "RATE_LIMITED",
        message: "Rate limit exceeded for the target host.",
        details: { retry_after_seconds: Math.ceil(hostVerdict.resetInMs / 1000) },
      },
    };
  }

  // 3. SSRF precheck (node:dns resolve4/resolve6, all answers validated, fail closed).
  const ssrfFn: SsrfFn = ctx.ssrfFn ?? ((host, hop) => ssrfCheck(host, undefined, hop ?? 0));
  const ssrfDecision = await ssrfFn(target.hostname, 0);
  if (ssrfDecision.decision !== "allow") {
    return {
      error: {
        code: "INVALID_INPUT",
        message: "Target host is not allowed.",
        details: { ssrf_decision: ssrfDecision.reason },
      },
    };
  }

  // 4+5. Fetch via core/fetcher.ts only — robots (ROBOTS_DISALLOWED / ROBOTS_UNREACHABLE) and
  //       per-hop SSRF + egress re-validation happen inside the fetch pipeline.
  const fetchFn = ctx.fetchFn ?? fetch;
  const egressCheck = (hostname: string): boolean => egressAllows(config, hostname);
  const fetched = await fetchPage(target.href, fetchFn, {
    ssrf: ssrfFn,
    robotsCache: ctx.robotsCache ?? DEFAULT_ROBOTS_CACHE,
    robotsPolicy: config.robotsPolicy,
    ...(options.method !== undefined ? { method: options.method } : {}),
    ...(options.body !== undefined ? { body: options.body } : {}),
    egressCheck,
  });
  if ("error" in fetched) {
    return fetchErrorToApiFailure(fetched.error);
  }

  // 6. One parse derives everything (markdown, links, forms, metadata input).
  const parsedPage = parseHtml(fetched.html, fetched.finalUrl);
  if ("error" in parsedPage) {
    return {
      error: { code: parsedPage.error.code, message: "Page exceeded parser limits." },
    };
  }

  // 7. Action map: snapshot-scoped refs with canonical targets and deny-category risks.
  const actionMap = await buildActionMap(parsedPage, fetched.finalUrl);

  // 8. Metadata BEFORE readability mutates the DOM (§8.7.4).
  const metadata = extractMetadata(parsedPage.root, fetched.finalUrl, {
    declared: fetched.encodingDeclared,
    used: fetched.encodingUsed,
  });

  // 9. Readability selects main content (destructive; metadata + action map already derived).
  const selection = selectMain(parsedPage.root);
  if ("error" in selection) {
    return { error: { code: selection.error.code, message: selection.error.message } };
  }

  // 10. Structured Markdown with escaping and the 500 KB cap.
  const markdownResult = toMarkdown(parsedPage.root, selection.scope);
  if ("error" in markdownResult) {
    return { error: { code: markdownResult.error.code, message: markdownResult.error.message } };
  }

  // 11. Signed snapshot + persistence (token binds id|owner_hash|expires_at with SERVER_SECRET).
  const snapshotId = crypto.randomUUID();
  const fetchedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + config.snapshotTtlSeconds * 1000).toISOString();
  const snapshotToken = await signSnapshotToken(
    config.serverSecret,
    snapshotId,
    ctx.principalHash,
    expiresAt,
  );

  // Page content is untrusted data: wrap markdown in the §8.6 boundary before storing/returning.
  const markdown = wrapUntrusted(markdownResult.markdown, fetched.finalUrl, fetchedAt);

  // HTML mirror for /v1/extract: bounded to 512 KB; truncation is disclosed, never silent.
  const mirror = htmlMirrorOf(fetched.html);
  const limitations: Limitation[] = [];
  if (actionMap.truncated) {
    limitations.push({
      code: "TRUNCATED",
      message: "Action map exceeded deployment caps; some actions were not included.",
    });
  }
  if (markdownResult.truncated) {
    limitations.push({
      code: "TRUNCATED",
      message: "Markdown exceeded the 500 KB snapshot cap and was truncated.",
    });
  }
  if (mirror.truncated) {
    limitations.push({
      code: "TRUNCATED",
      message:
        "Page exceeded the inline extraction mirror cap; selector extraction operates on a truncated copy.",
    });
  }

  const snapshot: Snapshot = {
    id: snapshotId,
    owner_hash: ctx.principalHash,
    source_url: fetched.finalUrl,
    fetched_at: fetchedAt,
    expires_at: expiresAt,
    markdown,
    metadata,
    actions: actionMap.actions,
    limitations,
    truncated: actionMap.truncated || markdownResult.truncated || mirror.truncated,
  };

  // DB binding is guaranteed by wrangler.toml; absence is a deployment error that fails closed
  // (uncaught -> 500) rather than silently skipping persistence.
  await insertSnapshot(ctx.db, snapshot, mirror.html);

  return { snapshot, snapshot_token: snapshotToken };
}
