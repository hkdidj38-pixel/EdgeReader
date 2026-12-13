/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Static-first hybrid routing. The static path (router.ts) is
 * always executed first and returned immediately on success without
 * LOW_CONFIDENCE. Browser fallback is considered ONLY for successful static
 * results carrying LOW_CONFIDENCE, only when the server-controlled browser
 * gate is enabled, and never after security/policy/resource/content-type
 * failures (those static errors pass through untouched with no attempt).
 * OX cycle-5 (G5 completion): a bounded robots snapshot (shared-engine
 * groups for the target + allowlisted origins, ≤4 origins, ≤24 KiB
 * encoded) is passed to the bridge, whose request-policy hook evaluates
 * robots for every browser-generated request (navigation, redirects,
 * frames, subresources, JS fetch/XHR) fail-closed on snapshot miss.
 * Snapshot unavailable/oversized/unreachable -> no browser attempt.
 * OX cycle-3 (G5 candidate): immediately before any browser attempt the
 * escalation target is re-checked against the shared destination policy
 * (robots) with a cache-bypassed bounded fetch, reusing the server-side
 * robotsPolicy/deps of the batch. A denial preserves the static result
 * (fallbackError = ROBOTS_*).
 *
 * One bounded browser attempt (browser-adapter) produces serialized live DOM
 * that goes through the same core/document processor; deterministic selection
 * prefers the browser result only when it has no LOW_CONFIDENCE limitation
 * and non-empty markdown. Otherwise the safe static result is preserved with
 * a REQUIRES_JAVASCRIPT limitation. Exactly one outcome per input.
 */

import { processDocument } from "../../src/core/document";
import { ApiError } from "../../src/core/errors";
import type { Limitation } from "../../src/types/index";
import { createDestinationPolicy } from "../../src/security/destination-policy";
import { fetchRobotsGroups, selectGroup, ROBOTS_USER_AGENT } from "../../src/security/robots";
import {
  attemptBrowserRender,
  type BrowserGateConfig,
  type RobotsSnapshot,
} from "./browser-adapter";
import {
  ACTOR_BATCH_TIME_BUDGET_MS,
  ACTOR_FETCH_LIMITS,
  processUrl,
  type ActorExecution,
  type ActorResultItem,
  type OutputField,
  type RouterDeps,
} from "./router";

export interface HybridDeps extends RouterDeps {
  /** Server-controlled browser gate (env-derived in main; never from input). */
  browserGate?: BrowserGateConfig | null;
  browserTimeoutMs?: number;
}

const FALLBACK_LIMITATION: Limitation = {
  code: "REQUIRES_JAVASCRIPT",
  message: "Browser fallback did not improve extraction; static result returned.",
};

const MAX_SNAPSHOT_ORIGINS = 4;
const MAX_SNAPSHOT_JSON_BYTES = 24 * 1024;

/**
 * Build the bounded robots snapshot handed to the Rust bridge.
 * Uses the shared robots engine/cache (fetchRobotsGroups) — no second
 * fetcher. Returns null (fail closed, no browser attempt) when any
 * origin is unreachable under fail_closed or the snapshot exceeds caps.
 */
export async function buildRobotsSnapshot(
  targetUrl: string,
  gate: BrowserGateConfig,
  deps: HybridDeps,
): Promise<RobotsSnapshot | null> {
  try {
    const target = new URL(targetUrl);
    const origins: string[] = [target.origin];
    for (const host of gate.allowedHosts) {
      if (origins.length >= MAX_SNAPSHOT_ORIGINS) break;
      const port =
        host === target.hostname && target.port !== "" ? `:${target.port}` : "";
      const origin = `${target.protocol}//${host}${port}`;
      if (!origins.includes(origin)) origins.push(origin);
    }
    const snapshot: RobotsSnapshot = { v: 1, origins: [] };
    for (const origin of origins) {
      const loaded = await fetchRobotsGroups(origin, {
        config: { robotsPolicy: deps.robotsPolicy ?? "fail_closed" },
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        fetchOptions: {
          ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
          ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
          ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
          ...(deps.fetchLimits ? { limits: deps.fetchLimits } : {}),
        },
      });
      if (loaded.status === "unreachable") return null;
      const group = selectGroup(loaded.groups, ROBOTS_USER_AGENT);
      snapshot.origins.push({
        origin,
        allow: group ? [...group.allow] : [],
        disallow: group ? [...group.disallow] : [],
      });
    }
    if (JSON.stringify(snapshot).length > MAX_SNAPSHOT_JSON_BYTES) return null;
    return snapshot;
  } catch {
    return null;
  }
}

function hasLowConfidence(item: ActorResultItem): boolean {
  return item.limitations.some((l) => l.code === "LOW_CONFIDENCE");
}

export async function processUrlHybrid(
  requestedUrl: string,
  index: number,
  outputFields: readonly OutputField[],
  mode: "static" | "hybrid",
  deps: HybridDeps = {},
): Promise<ActorResultItem> {
  const staticItem = await processUrl(requestedUrl, index, outputFields, deps);
  const execution: ActorExecution = {
    mode,
    fallbackAttempted: false,
    fallbackSucceeded: false,
    selectedSource: "static",
  };
  const withExecution = (item: ActorResultItem): ActorResultItem => ({ ...item, execution });

  if (mode !== "hybrid") return withExecution(staticItem);
  const gate = deps.browserGate ?? null;
  if (!gate || (!gate.pinned && gate.allowedHosts.length === 0)) {
    execution.fallbackError = "BROWSER_DISABLED";
    return withExecution(staticItem);
  }
  // Never fall back after static failure (policy/resource/content-type/etc.)
  // or on high-confidence success.
  if (staticItem.status !== "ok" || !hasLowConfidence(staticItem)) {
    return withExecution(staticItem);
  }

  const targetUrl = staticItem.finalUrl ?? requestedUrl;
  // G5: fresh shared-policy (robots) re-check of the exact escalation
  // target. Fail closed on any parse/policy error; preserve static.
  {
    const policy = createDestinationPolicy(
      { robotsPolicy: deps.robotsPolicy ?? "fail_closed" },
      {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
        ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
        ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
        fetchLimits: deps.fetchLimits ?? ACTOR_FETCH_LIMITS,
        bypassRobotsCache: true,
      },
    );
    let verdict: { allowed: boolean; code?: string } = { allowed: false, code: "ROBOTS_UNREACHABLE" };
    try {
      verdict = await policy(new URL(targetUrl), 0, "page");
    } catch {
      verdict = { allowed: false, code: "ROBOTS_UNREACHABLE" };
    }
    if (!verdict.allowed) {
      execution.fallbackError = verdict.code ?? "ROBOTS_DISALLOWED";
      return withExecution({
        ...staticItem,
        limitations: [...staticItem.limitations, FALLBACK_LIMITATION],
      });
    }
  }

  // G5: bounded robots snapshot for in-browser mediation (fail closed).
  const robotsSnapshot = await buildRobotsSnapshot(targetUrl, gate, deps);
  if (!robotsSnapshot) {
    execution.fallbackError = "ROBOTS_UNREACHABLE";
    return withExecution({
      ...staticItem,
      limitations: [...staticItem.limitations, FALLBACK_LIMITATION],
    });
  }

  execution.fallbackAttempted = true;
  const attempt = await attemptBrowserRender(targetUrl, gate, {
    timeoutMs: deps.browserTimeoutMs ?? 15_000,
    maxResponseBytes: ACTOR_FETCH_LIMITS.maxCompressedBytes ?? 1024 * 1024,
    maxSerializedBytes: ACTOR_FETCH_LIMITS.maxDecompressedBytes ?? 1024 * 1024,
    robotsSnapshot,
  });
  if (!attempt.ok) {
    execution.fallbackError = attempt.code;
    return withExecution({
      ...staticItem,
      limitations: [...staticItem.limitations, FALLBACK_LIMITATION],
    });
  }

  let outputs;
  try {
    const fetchedAt = deps.now ? deps.now() : new Date().toISOString();
    outputs = processDocument(attempt.html, attempt.finalUrl, null, fetchedAt, {
      includeContentHtml: false,
    });
  } catch (err) {
    execution.fallbackError = err instanceof ApiError ? err.code : "INTERNAL";
    return withExecution({
      ...staticItem,
      limitations: [...staticItem.limitations, FALLBACK_LIMITATION],
    });
  }

  const browserMarkdown = outputs.markdown.trim();
  const browserBetter =
    browserMarkdown.length > 0 &&
    !outputs.limitations.some((l) => l.code === "LOW_CONFIDENCE");
  if (!browserBetter) {
    execution.fallbackError = "NO_IMPROVEMENT";
    return withExecution({
      ...staticItem,
      limitations: [...staticItem.limitations, FALLBACK_LIMITATION],
    });
  }

  execution.fallbackSucceeded = true;
  execution.selectedSource = "browser";
  const wanted = new Set(outputFields);
  const item: ActorResultItem = {
    schemaVersion: 1,
    index,
    requestedUrl,
    finalUrl: attempt.finalUrl,
    status: "ok",
    limitations: outputs.limitations,
    truncated: outputs.truncated,
    execution,
  };
  if (wanted.has("markdown")) item.markdown = outputs.markdown;
  if (wanted.has("metadata")) item.metadata = outputs.metadata;
  if (wanted.has("actions")) item.actions = outputs.actions;
  return item;
}

/**
 * Sequential hybrid batch mirroring runStaticBatch's streaming contract,
 * including the same server-defined time budget: URLs not started before
 * the deadline emit structured RESOURCE_LIMIT_EXCEEDED items (with static
 * execution metadata, no browser attempt) instead of being fetched late.
 */
export async function runHybridBatch(
  input: { urls: string[]; mode: "static" | "hybrid"; outputFields: OutputField[] },
  deps: HybridDeps,
  onItem: (item: ActorResultItem) => Promise<void> | void,
): Promise<{ processed: number; skipped: number }> {
  const budgetMs = deps.batchBudgetMs ?? ACTOR_BATCH_TIME_BUDGET_MS;
  const clock = deps.nowMs ?? Date.now;
  const startedAt = clock();
  let processed = 0;
  let skipped = 0;
  for (let index = 0; index < input.urls.length; index++) {
    if (index > 0 && clock() - startedAt > budgetMs) {
      for (let rest = index; rest < input.urls.length; rest++) {
        await onItem({
          schemaVersion: 1,
          index: rest,
          requestedUrl: input.urls[rest] as string,
          finalUrl: null,
          status: "error",
          limitations: [],
          truncated: false,
          error: {
            code: "RESOURCE_LIMIT_EXCEEDED",
            message: "Batch time budget exceeded; URL was not processed.",
          },
          execution: {
            mode: input.mode,
            fallbackAttempted: false,
            fallbackSucceeded: false,
            selectedSource: "static",
          },
        });
        skipped++;
      }
      break;
    }
    const item = await processUrlHybrid(
      input.urls[index] as string,
      index,
      input.outputFields,
      input.mode,
      deps,
    );
    await onItem(item);
    processed++;
  }
  return { processed, skipped };
}
