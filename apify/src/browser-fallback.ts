/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Shared browser escalation for the hybrid profile — the
 * single implementation used by BOTH the batch router (processUrlHybrid)
 * and the REST/MCP openUrl fallback (createBrowserFallback), so the two
 * surfaces cannot drift:
 *
 *   fresh robots re-check -> bounded robots snapshot -> one bounded
 *   attempt -> same core/document pass -> deterministic selection
 *   (browser result wins only with no LOW_CONFIDENCE and non-empty
 *   markdown; otherwise the static result is preserved with
 *   REQUIRES_JAVASCRIPT).
 *
 * Callers own the gate check (missing/disabled gate -> static unchanged)
 * and the static-success precondition; this module never initiates a
 * fetch of its own beyond the robots re-check/snapshot, and never runs
 * without a target that already passed the shared security boundary.
 */

import { processDocument, type DocumentOutputs } from "../../src/core/document";
import { ApiError } from "../../src/core/errors";
import type { BrowserFallback } from "../../src/config";
import type { Limitation } from "../../src/types/index";
import { createDestinationPolicy } from "../../src/security/destination-policy";
import { fetchRobotsGroups, selectGroup, ROBOTS_USER_AGENT } from "../../src/security/robots";
import {
  attemptBrowserRender,
  browserContainmentHealthy,
  type BrowserGateConfig,
  type RobotsSnapshot,
} from "./browser-adapter";
import { ACTOR_FETCH_LIMITS } from "./router";
import type { HybridDeps } from "./hybrid-router";

/** Appended to the preserved static result whenever escalation does not improve it. */
export const FALLBACK_LIMITATION: Limitation = {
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
      if (deps.signal?.aborted) return null;
      const loaded = await fetchRobotsGroups(origin, {
        config: { robotsPolicy: deps.robotsPolicy ?? "fail_closed" },
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        fetchOptions: {
          ...(deps.signal ? { signal: deps.signal } : {}),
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
    if (snapshot.origins.some((entry) =>
      entry.allow.length + entry.disallow.length > 512 ||
      [...entry.allow, ...entry.disallow].some((rule) => Buffer.byteLength(rule, "utf8") > 2048)
    )) return null;
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SNAPSHOT_JSON_BYTES) return null;
    return snapshot;
  } catch {
    return null;
  }
}

export type EscalationOutcome =
  | { improved: true; outputs: DocumentOutputs; finalUrl: string }
  | { improved: false; error: string; attempted: boolean };

/**
 * One bounded escalation attempt for `targetUrl` (which must already be a
 * LOW_CONFIDENCE static result behind an enabled gate). `attempted` is
 * false only for pre-attempt fail-closed paths (robots re-check denied,
 * snapshot unavailable); true once the bridge was spawned (including
 * attempts that failed or produced no improvement).
 */
export async function escalateToBrowser(
  targetUrl: string,
  gate: BrowserGateConfig,
  deps: HybridDeps,
  options: { includeContentHtml?: boolean } = {},
): Promise<EscalationOutcome> {
  if (!browserContainmentHealthy()) return { improved: false, error: "TEARDOWN_FAILED", attempted: false };
  let host: string;
  try { host = new URL(targetUrl).hostname.toLowerCase().replace(/^\[|\]$/g, ""); }
  catch { return { improved: false, error: "INVALID_URL", attempted: false }; }
  if (deps.signal?.aborted || !gate.allowedHosts.includes(host)) {
    return { improved: false, error: deps.signal?.aborted ? "TIMEOUT" : "POLICY_DENIED", attempted: false };
  }
  // Fresh shared-policy (robots) re-check of the exact escalation target.
  // Fail closed on any parse/policy error; preserve static.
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
        ...(deps.signal ? { signal: deps.signal } : {}),
      },
    );
    let verdict: { allowed: boolean; code?: string } = { allowed: false, code: "ROBOTS_UNREACHABLE" };
    try {
      verdict = await policy(new URL(targetUrl), 0, "page");
    } catch {
      verdict = { allowed: false, code: "ROBOTS_UNREACHABLE" };
    }
    if (!verdict.allowed) {
      return { improved: false, error: verdict.code ?? "ROBOTS_DISALLOWED", attempted: false };
    }
  }

  // Bounded robots snapshot for in-browser mediation (fail closed).
  const robotsSnapshot = await buildRobotsSnapshot(targetUrl, gate, deps);
  if (deps.signal?.aborted) return { improved: false, error: "TIMEOUT", attempted: false };
  if (!robotsSnapshot) {
    return { improved: false, error: "ROBOTS_UNREACHABLE", attempted: false };
  }

  const attempt = await attemptBrowserRender(targetUrl, gate, {
    timeoutMs: deps.browserTimeoutMs ?? 15_000,
    maxResponseBytes: ACTOR_FETCH_LIMITS.maxCompressedBytes ?? 1024 * 1024,
    maxSerializedBytes: ACTOR_FETCH_LIMITS.maxDecompressedBytes ?? 1024 * 1024,
    robotsSnapshot,
  }, deps.signal);
  if (!attempt.ok) {
    return { improved: false, error: attempt.code, attempted: true };
  }

  let outputs: DocumentOutputs;
  try {
    const fetchedAt = deps.now ? deps.now() : new Date().toISOString();
    outputs = processDocument(attempt.html, attempt.finalUrl, null, fetchedAt, {
      includeContentHtml: options.includeContentHtml ?? false,
    });
  } catch (err) {
    return {
      improved: false,
      error: err instanceof ApiError ? err.code : "INTERNAL",
      attempted: true,
    };
  }

  const browserMarkdown = outputs.markdown.trim();
  const browserBetter =
    browserMarkdown.length > 0 &&
    !outputs.limitations.some((l) => l.code === "LOW_CONFIDENCE");
  if (!browserBetter) {
    return { improved: false, error: "NO_IMPROVEMENT", attempted: true };
  }
  return { improved: true, outputs, finalUrl: attempt.finalUrl };
}

/**
 * Build the server-injected browser fallback used by the REST/MCP openUrl
 * pipeline (hybrid profile). Returns null when the gate is missing or has
 * no destinations (static unchanged); otherwise escalates with
 * includeContentHtml so /v1/extract keeps working on the snapshot, and on
 * any non-improving outcome preserves the static result with the shared
 * REQUIRES_JAVASCRIPT limitation (batch parity).
 */
export function createBrowserFallback(deps: HybridDeps): BrowserFallback {
  return async ({ url, staticOutputs, staticFinalUrl, signal }) => {
    const gate = deps.browserGate ?? null;
    if (!gate || gate.allowedHosts.length === 0) return null;
    const outcome = await escalateToBrowser(url, gate, { ...deps, ...(signal ? { signal } : {}) }, { includeContentHtml: true });
    if (outcome.improved) {
      return { outputs: outcome.outputs, finalUrl: outcome.finalUrl };
    }
    return {
      outputs: {
        ...staticOutputs,
        limitations: [...staticOutputs.limitations, FALLBACK_LIMITATION],
      },
      finalUrl: staticFinalUrl,
    };
  };
}
