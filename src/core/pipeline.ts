/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Orchestrate the static read pipeline shared by /v1/open and /v1/act:
 * URL validation → SSRF → robots → bounded fetch → single parse → metadata → readability →
 * markdown → action map → snapshot persistence → signed reference. No fetch outside
 * core/fetcher; no DB write outside storage/snapshots.
 */

import { type Config, type Env, loadConfig, resolveSnapshotStore } from "../config";
import { mintSnapshotToken } from "../security/authorization";
import { createDestinationPolicy } from "../security/destination-policy";
import { isolateRateLimiter, type RateLimitDecision } from "../security/rate-limit";
import type { SsrfDecision } from "../security/ssrf";
import type { Snapshot } from "../types/index";
import type { BodyDecoder } from "./body-codec";
import { type DocumentOutputs, processDocument } from "./document";
import { ApiError } from "./errors";
import { DEFAULT_FETCH_LIMITS, type FetchFailure, fetchPage, type TransportFn } from "./fetcher";
import { canonicalize } from "./url-policy";

// Compatibility re-exports: the runtime-independent document core now lives in
// ./document; existing pipeline importers (routes, MCP) keep working unchanged.
export { type DocumentOutputs, processDocument } from "./document";

export interface PipelineDeps {
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  transportFn?: TransportFn;
  decodeBody?: BodyDecoder;
  fetchLimits?: Partial<import("./fetcher").FetchLimits>;
  now?: () => number;
  /** Test-only per-host rate-check override; production uses the isolate limiter. */
  hostRateCheck?: (host: string) => { allowed: boolean; retryAfterSec: number };
}

/**
 * Fetch options for a page/action request from deployment env: pinned
 * transport + decoder + fetch profile (Node.js), plus the
 * shared destination policy. Single canonical builder for REST act and MCP
 * edge_act so both surfaces fetch identically.
 */
export function pageFetchOptionsFromEnv(
  env: Env,
  init: { method: "GET" | "POST"; body?: string },
): Parameters<typeof fetchPage>[1] {
  const deps = transportDepsFromEnv(env);
  const config = loadConfig(env);
  return {
    method: init.method,
    hostRateCheck: checkHostRate,
    allowSingleLabelHosts: config.allowSingleLabelHosts,
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
    ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
    ...(deps.fetchLimits ? { limits: deps.fetchLimits } : {}),
    destinationPolicy: createDestinationPolicy(
      { robotsPolicy: config.robotsPolicy },
      {
        ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
        ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
        allowSingleLabelHosts: config.allowSingleLabelHosts,
      },
    ),
  };
}

/** Transport/limit wiring from deployment env (Node.js runtime injects pinned transport + 1 MiB profile). */
export function transportDepsFromEnv(env: Env): PipelineDeps {
  const deps: PipelineDeps = {};
  if (env.transportFn) deps.transportFn = env.transportFn;
  if (env.decodeBody) deps.decodeBody = env.decodeBody;
  if (env.fetchLimits) deps.fetchLimits = env.fetchLimits;
  return deps;
}

export interface OpenPipelineResult {
  snapshot: Snapshot;
  snapshotToken: string;
}

function checkHostRate(host: string): RateLimitDecision {
  return isolateRateLimiter().checkHost(host);
}

export function fetchFailureToApiError(failure: FetchFailure, message: string): ApiError {
  return new ApiError(failure.code, message, undefined, undefined, failure.retryAfterSec);
}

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
  await resolveSnapshotStore(input.env).insertSnapshot({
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

/** Stop waiting at the request deadline, including for injected fallbacks. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new ApiError("TIMEOUT", "Request deadline exceeded."));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function openUrl(
  rawUrl: string,
  ownerHash: string,
  env: Env,
  deps: PipelineDeps = {},
): Promise<OpenPipelineResult> {
  const config = loadConfig(env);
  const signal = AbortSignal.timeout(
    env.fetchLimits?.totalTimeoutMs ?? DEFAULT_FETCH_LIMITS.totalTimeoutMs,
  );
  const canonical = canonicalize(rawUrl, config.allowSingleLabelHosts);
  if (canonical.error || !canonical.url) {
    throw new ApiError("INVALID_INPUT", canonical.error?.message ?? "Invalid URL.");
  }
  const url = canonical.url;

  // Shared destination policy: the fetcher evaluates it before the initial
  // request AND before every redirect destination (robots included), after
  // canonicalization + SSRF classification. No separate pre-check here.
  // Effective transport wiring: explicit deps win over deployment env wiring
  // (Node.js runtime injects the pinned transport + 1 MiB profile via env).
  const effective: PipelineDeps = { ...transportDepsFromEnv(env), ...deps };
  const fetched = await fetchPage(url.toString(), {
    signal,
    ...(effective.fetchFn ? { fetchFn: effective.fetchFn } : {}),
    ...(effective.ssrfCheckFn ? { ssrfCheckFn: effective.ssrfCheckFn } : {}),
    ...(effective.transportFn ? { transportFn: effective.transportFn } : {}),
    ...(effective.decodeBody ? { decodeBody: effective.decodeBody } : {}),
    ...(effective.fetchLimits ? { limits: effective.fetchLimits } : {}),
    // Per-host destination limiting (EDR-005): shared isolate limiter, one
    // check per page-mode hop inside the fetcher. Isolate-local best-effort.
    hostRateCheck: effective.hostRateCheck ?? checkHostRate,
    allowSingleLabelHosts: config.allowSingleLabelHosts,
    destinationPolicy: createDestinationPolicy(
      { robotsPolicy: config.robotsPolicy },
      {
        signal,
        ...(effective.fetchFn ? { fetchFn: effective.fetchFn } : {}),
        ...(effective.ssrfCheckFn ? { ssrfCheckFn: effective.ssrfCheckFn } : {}),
        ...(effective.transportFn ? { transportFn: effective.transportFn } : {}),
        ...(effective.decodeBody ? { decodeBody: effective.decodeBody } : {}),
        ...(effective.fetchLimits ? { fetchLimits: effective.fetchLimits } : {}),
        allowSingleLabelHosts: config.allowSingleLabelHosts,
      },
    ),
  });
  if (!fetched.ok) {
    throw fetchFailureToApiError(fetched, `Fetch failed: ${fetched.reason ?? fetched.code}`);
  }

  const fetchedAt = new Date().toISOString();
  const outputs = processDocument(
    fetched.body,
    fetched.finalUrl,
    fetched.encodingDeclared,
    fetchedAt,
  );

  // Hybrid profile hook: after a SUCCESSFUL static extraction that carries
  // LOW_CONFIDENCE, the server-controlled browser fallback may improve the
  // result. Never reached after a security/policy denial (the fetch above
  // threw), never without LOW_CONFIDENCE, and a null/throwing fallback
  // keeps the static result byte-identical.
  let finalOutputs = outputs;
  let finalUrl = fetched.finalUrl;
  if (env.browserFallback && outputs.limitations.some((l) => l.code === "LOW_CONFIDENCE")) {
    try {
      const improved = await untilAborted(
        env.browserFallback({
          url: fetched.finalUrl,
          staticOutputs: outputs,
          staticFinalUrl: fetched.finalUrl,
          signal,
        }),
        signal,
      );
      if (improved) {
        finalOutputs = improved.outputs;
        finalUrl = improved.finalUrl;
      }
    } catch {
      // Fallback is best-effort: static result stands.
    }
  }

  if (signal.aborted) throw new ApiError("TIMEOUT", "Request deadline exceeded.");
  return persistSignedSnapshot({
    env,
    config,
    outputs: finalOutputs,
    finalUrl,
    ownerHash,
    ...(deps.now ? { now: deps.now() } : {}),
  });
}
