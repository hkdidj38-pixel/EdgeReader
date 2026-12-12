/**
 * Responsibility: Orchestrate the static read pipeline shared by /v1/open and /v1/act:
 * URL validation → SSRF → robots → bounded fetch → single parse → metadata → readability →
 * markdown → action map → snapshot persistence → signed reference. No fetch outside
 * core/fetcher; no DB write outside storage/snapshots.
 */

import { type Config, type Env, loadConfig } from "../config";
import { mintSnapshotToken } from "../security/authorization";
import { createDestinationPolicy } from "../security/destination-policy";
import { isolateRateLimiter } from "../security/rate-limit";
import type { SsrfDecision } from "../security/ssrf";
import { insertSnapshot } from "../storage/snapshots";
import type { Snapshot } from "../types/index";
import type { BodyDecoder } from "./body-codec";
import { type DocumentOutputs, processDocument } from "./document";
import { ApiError, type ErrorCode } from "./errors";
import { type FetchErrorCode, fetchPage, type TransportFn } from "./fetcher";
import { canonicalize } from "./url-policy";

// Compatibility re-exports: the runtime-independent document core now lives in
// ./document; existing pipeline importers (routes, MCP) keep working unchanged.
export { type DocumentOutputs, processDocument } from "./document";

export interface PipelineDeps {
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  transportFn?: TransportFn;
  decodeBody?: BodyDecoder;
  now?: () => number;
  /** Test-only per-host rate-check override; production uses the isolate limiter. */
  hostRateCheck?: (host: string) => { allowed: boolean; retryAfterSec: number };
}

export interface OpenPipelineResult {
  snapshot: Snapshot;
  snapshotToken: string;
}

const FETCH_CODE_MAP: Record<FetchErrorCode, ErrorCode> = {
  INVALID_INPUT: "INVALID_INPUT",
  UNSUPPORTED_CONTENT_TYPE: "UNSUPPORTED_CONTENT_TYPE",
  UPSTREAM_FAILURE: "UPSTREAM_FAILURE",
  TIMEOUT: "TIMEOUT",
  RESOURCE_LIMIT_EXCEEDED: "RESOURCE_LIMIT_EXCEEDED",
  ROBOTS_DISALLOWED: "ROBOTS_DISALLOWED",
  ROBOTS_UNREACHABLE: "ROBOTS_UNREACHABLE",
  RATE_LIMITED: "RATE_LIMITED",
};

/** Persist a parsed document as an owner-scoped snapshot and mint its signed reference. */
export async function persistSignedSnapshot(input: {
  env: Env;
  config: Config;
  outputs: DocumentOutputs;
  finalUrl: string;
  ownerHash: string;
  now?: number;
}): Promise<OpenPipelineResult> {
  const now = input.now ?? Date.now();
  const expiresAt = new Date(now + input.config.snapshotTtlSeconds * 1000).toISOString();
  const snapshot: Snapshot = {
    id: crypto.randomUUID(),
    owner_hash: input.ownerHash,
    source_url: input.finalUrl,
    fetched_at: new Date(now).toISOString(),
    expires_at: expiresAt,
    markdown: input.outputs.markdown,
    metadata: input.outputs.metadata,
    actions: input.outputs.actions,
    limitations: input.outputs.limitations,
    truncated: input.outputs.truncated,
  };
  await insertSnapshot(input.env.DB, {
    snapshot,
    contentHtml: input.outputs.contentHtml,
    ttlSeconds: input.config.snapshotTtlSeconds,
  });
  const snapshotToken = await mintSnapshotToken(input.env.SERVER_SECRET, {
    id: snapshot.id,
    owner: input.ownerHash,
    exp: expiresAt,
  });
  return { snapshot, snapshotToken };
}

export async function openUrl(
  rawUrl: string,
  ownerHash: string,
  env: Env,
  deps: PipelineDeps = {},
): Promise<OpenPipelineResult> {
  const config = loadConfig(env);
  const canonical = canonicalize(rawUrl, config.allowSingleLabelHosts);
  if (canonical.error || !canonical.url) {
    throw new ApiError("INVALID_INPUT", canonical.error?.message ?? "Invalid URL.");
  }
  const url = canonical.url;

  // Shared destination policy: the fetcher evaluates it before the initial
  // request AND before every redirect destination (robots included), after
  // canonicalization + SSRF classification. No separate pre-check here.
  const fetched = await fetchPage(url.toString(), {
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
    ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
    ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
    // Per-host destination limiting (EDR-005): shared isolate limiter, one
    // check per page-mode hop inside the fetcher. Isolate-local best-effort.
    hostRateCheck: deps.hostRateCheck ?? ((host) => isolateRateLimiter().checkHost(host)),
    destinationPolicy: createDestinationPolicy(
      { robotsPolicy: config.robotsPolicy },
      {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
        ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
        ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
      },
    ),
  });
  if (!fetched.ok) {
    throw new ApiError(
      FETCH_CODE_MAP[fetched.code],
      `Fetch failed: ${fetched.reason ?? fetched.code}`,
    );
  }

  const fetchedAt = new Date().toISOString();
  const outputs = processDocument(
    fetched.body,
    fetched.finalUrl,
    fetched.encodingDeclared,
    fetchedAt,
  );
  return persistSignedSnapshot({
    env,
    config,
    outputs,
    finalUrl: fetched.finalUrl,
    ownerHash,
    ...(deps.now ? { now: deps.now() } : {}),
  });
}
