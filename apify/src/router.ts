/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Static-only batch router for the EdgeReader Apify Actor.
 * Validates the bounded Actor input, then for each URL (sequentially, stable
 * order) runs the one shared pipeline: canonicalize (core/url-policy) ->
 * shared destination policy incl. robots (security/destination-policy) ->
 * bounded static retrieval over the pinned Node transport (core/fetcher +
 * body-codec) -> document processing (core/document). No external REST service call,
 * no snapshot tokens, no browser, no billing. Test-only dependency
 * injection (transport/limits/clock) exists on RouterDeps; it is never exposed
 * through Actor input, and user input cannot override security limits.
 */

import type { BodyDecoder } from "../../src/core/body-codec";
import { processDocument } from "../../src/core/document";
import { ApiError } from "../../src/core/errors";
import {
  DEFAULT_FETCH_LIMITS,
  type FetchErrorCode,
  type FetchLimits,
  fetchPage,
  type TransportFn,
} from "../../src/core/fetcher";
import { canonicalize } from "../../src/core/url-policy";
import { createDestinationPolicy } from "../../src/security/destination-policy";
import { createRateLimiter, type RateLimiter } from "../../src/security/rate-limit";
import type { SsrfDecision } from "../../src/security/ssrf";
import type { ActionRef, Limitation, PageMetadata } from "../../src/types/index";
import { createNodeBodyDecoder, createNodeHttpTransport } from "./node-http-transport";

/** Batch bound derived from the existing extraction cap (max_results = 100). */
export const MAX_ACTOR_URLS = 100;
/** URL bound matching the REST/MCP open schemas. */
export const MAX_ACTOR_URL_LENGTH = 8192;

/**
 * Server-defined Actor resource profile (S4.1, owner-decision-gated): encoded
 * and decoded caps of 1 MiB — chosen from measured
 * fresh-process memory (see scripts/memory-benchmark.mjs): with the S4.1
 * optimizations retained, a 1 MiB envelope fits the 256 MiB target under the
 * runtime allocator settings in apify/Dockerfile, while near-2 MiB documents
 * do not. This profile applies
 * only when the caller does not inject test limits, and Actor input cannot
 * override it (validateActorInput rejects limit fields). Documents over the
 * profile return structured RESOURCE_LIMIT_EXCEEDED outcomes.
 */
export const ACTOR_FETCH_LIMITS: Partial<FetchLimits> = {
  maxCompressedBytes: 1024 * 1024,
  maxDecompressedBytes: 1024 * 1024,
};

/**
 * Server-defined batch wall-clock budget (F10). URLs are processed
 * sequentially and each fetch is already time-bounded by the fetcher
 * (per-hop/total timeouts), but 100 URLs × (robots + page) worst-case still
 * exceeds any sane run envelope. When the budget is exhausted BEFORE an item
 * starts, every remaining URL is emitted immediately as a structured
 * RESOURCE_LIMIT_EXCEEDED item ("not processed") instead of being fetched
 * past the deadline or dropped silently. An item already in flight when the
 * deadline passes finishes under its own fetcher timeouts. Server-side only
 * (RouterDeps injection for tests); Actor input cannot override it.
 */
export const ACTOR_BATCH_TIME_BUDGET_MS = 5 * 60 * 1000;

export const OUTPUT_FIELDS = ["markdown", "metadata", "actions", "limitations", "truncated"] as const;
export type OutputField = (typeof OUTPUT_FIELDS)[number];

export type ActorMode = "static" | "hybrid";

export interface StaticBatchInput {
  urls: string[];
  mode: ActorMode;
  outputFields: OutputField[];
}

/** Additive hybrid execution metadata (schemaVersion stays 1). */
export interface ActorExecution {
  mode: ActorMode;
  fallbackAttempted: boolean;
  fallbackSucceeded: boolean;
  selectedSource: "static" | "browser";
  fallbackError?: string;
}

export interface ActorResultError {
  code: string;
  message: string;
}

export interface ActorResultItem {
  schemaVersion: 1;
  index: number;
  requestedUrl: string;
  finalUrl: string | null;
  status: "ok" | "error";
  markdown?: string;
  metadata?: PageMetadata;
  actions?: ActionRef[];
  limitations: Limitation[];
  truncated: boolean;
  error?: ActorResultError;
  execution?: ActorExecution;
}

export interface RouterDeps {
  signal?: AbortSignal;
  transportFn?: TransportFn;
  decodeBody?: BodyDecoder;
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  /** Server-defined robots policy (never from Actor input). Default fail_closed. */
  robotsPolicy?: string;
  /** Test-only limit injection; production callers leave server defaults. */
  fetchLimits?: Partial<FetchLimits>;
  /** Clock injection for deterministic fixtures. */
  now?: () => string;
  /** Monotonic-ish clock for the batch budget (tests); defaults to Date.now. */
  nowMs?: () => number;
  /** Server-defined batch budget override (tests only; never Actor input). */
  batchBudgetMs?: number;
  /** Per-host limiter shared across the batch (tests may inject their own). */
  hostRateLimiter?: RateLimiter;
}

let defaultHostLimiter: RateLimiter | null = null;

/** Process-wide default host limiter for callers that pass no deps (tests). */
export function defaultActorHostLimiter(): RateLimiter {
  if (defaultHostLimiter === null) defaultHostLimiter = createRateLimiter();
  return defaultHostLimiter;
}

/** Production deps: pinned Node transport + Node body decoder, server defaults. */
export function createDefaultRouterDeps(): RouterDeps {
  return {
    transportFn: createNodeHttpTransport(),
    decodeBody: createNodeBodyDecoder(),
    hostRateLimiter: createRateLimiter(),
  };
}

const FIXED_ERROR_MESSAGES: Record<string, string> = {
  INVALID_INPUT: "Invalid URL input.",
  ROBOTS_DISALLOWED: "Destination denied by robots policy.",
  ROBOTS_UNREACHABLE: "Robots policy could not be verified; failing closed.",
  UNSUPPORTED_CONTENT_TYPE: "Unsupported content type.",
  RESOURCE_LIMIT_EXCEEDED: "Resource limit exceeded.",
  TIMEOUT: "Upstream request timed out.",
  UPSTREAM_FAILURE: "Upstream fetch failed.",
  RATE_LIMITED: "Destination host rate limit exceeded.",
};

function fixedMessage(code: string): string {
  return FIXED_ERROR_MESSAGES[code] ?? FIXED_ERROR_MESSAGES["UPSTREAM_FAILURE"] as string;
}

export class ActorInputError extends Error {
  readonly code = "INVALID_INPUT";
  constructor(message: string) {
    super(message);
    this.name = "ActorInputError";
  }
}

const ALLOWED_INPUT_KEYS = new Set(["urls", "mode", "outputFields"]);

/**
 * Validate raw Actor input before any network request. Rejects unknown fields
 * (headers, credentials, proxies, browser modes, policy overrides, limits),
 * non-static modes, unbounded batches, and malformed shapes. Per-URL canonical
 * failures become structured per-item outcomes in the router, not whole-run
 * failures; shape failures reject the whole input.
 */
export interface BatchInputOptions {
  /** Modes this profile accepts (the static profile: exactly ["static"]). */
  allowedModes: readonly ActorMode[];
  /** Mode applied when the field is omitted. */
  defaultMode: ActorMode;
  /** Error text thrown for a mode outside allowedModes. */
  modeErrorMessage: string;
}

/**
 * Shared Actor input validation for both build profiles: field whitelist,
 * URL/output bounds, and mode policy supplied by the profile (the static
 * entrypoint keeps its exact "Unsupported execution mode: static only."
 * contract; the hybrid entrypoint additionally accepts "hybrid").
 */
export function validateBatchInput(raw: unknown, options: BatchInputOptions): StaticBatchInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ActorInputError("Actor input must be an object.");
  }
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      throw new ActorInputError(`Unsupported input field: ${key}`);
    }
  }
  const rawMode = input["mode"];
  const mode = rawMode === undefined ? options.defaultMode : rawMode;
  if (typeof mode !== "string" || !(options.allowedModes as readonly string[]).includes(mode)) {
    throw new ActorInputError(options.modeErrorMessage);
  }
  const urls = input["urls"];
  if (!Array.isArray(urls) || urls.length === 0 || urls.length > MAX_ACTOR_URLS) {
    throw new ActorInputError(`urls must be an array of 1..${MAX_ACTOR_URLS} URLs.`);
  }
  for (const url of urls) {
    if (typeof url !== "string" || url.length === 0 || url.length > MAX_ACTOR_URL_LENGTH) {
      throw new ActorInputError("Each URL must be a non-empty string within the length limit.");
    }
  }
  let outputFields: OutputField[] = [...OUTPUT_FIELDS];
  const rawFields = input["outputFields"];
  if (rawFields !== undefined) {
    if (!Array.isArray(rawFields) || rawFields.length === 0) {
      throw new ActorInputError("outputFields must be a non-empty array when provided.");
    }
    const seen = new Set<string>();
    for (const field of rawFields) {
      if (typeof field !== "string" || !(OUTPUT_FIELDS as readonly string[]).includes(field)) {
        throw new ActorInputError(`Unsupported output field: ${String(field)}`);
      }
      if (seen.has(field)) {
        throw new ActorInputError(`Duplicate output field: ${field}`);
      }
      seen.add(field);
    }
    outputFields = rawFields as OutputField[];
  }
  return { urls: urls as string[], mode: mode as ActorMode, outputFields };
}

/** Static profile: mode must be "static" (or omitted). */
export function validateActorInput(raw: unknown): StaticBatchInput {
  return validateBatchInput(raw, {
    allowedModes: ["static"],
    defaultMode: "static",
    modeErrorMessage: "Unsupported execution mode: static only.",
  });
}

function errorItem(
  index: number,
  requestedUrl: string,
  code: string,
  message?: string,
): ActorResultItem {
  return {
    schemaVersion: 1,
    index,
    requestedUrl,
    finalUrl: null,
    status: "error",
    limitations: [],
    truncated: false,
    error: { code, message: message ?? fixedMessage(code) },
  };
}

/** Process one URL into exactly one structured outcome. Never throws for page/network failures. */
export async function processUrl(
  requestedUrl: string,
  index: number,
  outputFields: readonly OutputField[],
  deps: RouterDeps = {},
): Promise<ActorResultItem> {
  const canonical = canonicalize(requestedUrl);
  if (canonical.error || !canonical.url) {
    return errorItem(index, requestedUrl, "INVALID_INPUT");
  }

  const effectiveLimits = deps.fetchLimits ?? ACTOR_FETCH_LIMITS;
  const destinationPolicy = createDestinationPolicy(
    { robotsPolicy: deps.robotsPolicy ?? "fail_closed" },
    {
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
      ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
      ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
      // The Actor 1 MiB profile also bounds robots retrieval (robots.ts
      // clamps further to its 500 KiB rules cap).
      fetchLimits: effectiveLimits,
    },
  );
  const hostRateLimiter = deps.hostRateLimiter ?? defaultActorHostLimiter();

  const fetched = await fetchPage(canonical.url.toString(), {
    ...(deps.signal ? { signal: deps.signal } : {}),
    method: "GET",
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
    ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
    ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
    limits: effectiveLimits,
    hostRateCheck: (host) => hostRateLimiter.checkHost(host),
    destinationPolicy,
  });
  if (!fetched.ok) {
    return errorItem(index, requestedUrl, fetched.code as FetchErrorCode);
  }

  let outputs;
  try {
    const fetchedAt = deps.now ? deps.now() : new Date().toISOString();
    // Actor output contract has no content-HTML field: skip serialization.
    outputs = processDocument(fetched.body, fetched.finalUrl, fetched.encodingDeclared, fetchedAt, {
      includeContentHtml: false,
    });
  } catch (err) {
    // Primary depth bound is the iterative parser check (core/parser);
    // a residual RangeError here is still a resource-limit outcome, not
    // an upstream failure.
    const code =
      err instanceof ApiError
        ? err.code
        : err instanceof RangeError
          ? "RESOURCE_LIMIT_EXCEEDED"
          : "UPSTREAM_FAILURE";
    return errorItem(index, requestedUrl, code);
  }

  const wanted = new Set(outputFields);
  const item: ActorResultItem = {
    schemaVersion: 1,
    index,
    requestedUrl,
    finalUrl: fetched.finalUrl,
    status: "ok",
    limitations: outputs.limitations,
    truncated: outputs.truncated,
  };
  if (wanted.has("markdown")) item.markdown = outputs.markdown;
  if (wanted.has("metadata")) item.metadata = outputs.metadata;
  if (wanted.has("actions")) item.actions = outputs.actions;
  // limitations/truncated are always present (contract fields); outputFields
  // gates only the bulky payload fields above.
  return item;
}

/**
 * Sequentially process a validated batch, invoking onItem incrementally for
 * each outcome (dataset writes stream; documents are not accumulated here).
 * Stable input order is preserved in the emitted indices.
 */
export async function runStaticBatch(
  input: StaticBatchInput,
  deps: RouterDeps,
  onItem: (item: ActorResultItem) => Promise<void> | void,
): Promise<{ processed: number; skipped: number }> {
  const budgetMs = deps.batchBudgetMs ?? ACTOR_BATCH_TIME_BUDGET_MS;
  const clock = deps.nowMs ?? Date.now;
  const startedAt = clock();
  let processed = 0;
  let skipped = 0;
  for (let index = 0; index < input.urls.length; index++) {
    const url = input.urls[index] as string;
    if (index > 0 && clock() - startedAt > budgetMs) {
      // Budget exhausted before this item started: emit a predictable
      // structured outcome for it and every remaining URL, then stop.
      for (let rest = index; rest < input.urls.length; rest++) {
        await onItem(
          errorItem(
            rest,
            input.urls[rest] as string,
            "RESOURCE_LIMIT_EXCEEDED",
            "Batch time budget exceeded; URL was not processed.",
          ),
        );
        skipped++;
      }
      break;
    }
    const item = await processUrl(url, index, input.outputFields, deps);
    await onItem(item);
    processed++;
  }
  return { processed, skipped };
}

export { DEFAULT_FETCH_LIMITS };
