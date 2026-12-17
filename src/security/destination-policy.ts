/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: The one canonical destination policy for normal-page retrieval.
 * Evaluates robots permission for an already-canonicalized destination (origin +
 * pathname + query, preserving existing query-path semantics) via the existing
 * robots parser/cache, and returns a structured verdict for the shared fetcher
 * gate. Canonical URL validation and SSRF address classification remain in
 * core/url-policy + core/fetcher (executed before this policy, per hop); this
 * module adds no second validator, parser, or classifier.
 *
 * Fail-closed: robots denial -> ROBOTS_DISALLOWED; robots unreachable under a
 * fail_closed policy -> ROBOTS_UNREACHABLE; any evaluation error ->
 * ROBOTS_UNREACHABLE. Robots.txt retrieval itself stays bounded and
 * non-recursive: it goes through fetchRobots -> fetchPage in "robots" mode,
 * which the fetcher exempts from this policy, and keeps the existing
 * same-authority redirect rule for robots.txt. Policy decisions are kept
 * separate from transport implementation: deps only narrow how the bounded
 * robots fetch is issued (same transport/ssrf hooks as the page fetch).
 */

import type { BodyDecoder } from "../core/body-codec";
import type { DestinationPolicyFn, FetchLimits, TransportFn } from "../core/fetcher";
import { fetchRobots } from "./robots";
import type { SsrfDecision } from "./ssrf";

export interface DestinationPolicyConfig {
  robotsPolicy: string;
}

export interface DestinationPolicyDeps {
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  transportFn?: TransportFn;
  decodeBody?: BodyDecoder;
  /**
   * Runtime fetch profile (e.g. the Actor's 1 MiB caps) threaded into the
   * robots fetch so robots retrieval obeys the same profile — robots.ts
   * additionally clamps decompressed size to its own 500 KiB rules cap.
   * Server-defined only; never caller-supplied.
   */
  fetchLimits?: Partial<FetchLimits>;
  /** Threaded into the robots fetch so single-label hosts allowed by deployment config are not re-rejected there. */
  allowSingleLabelHosts?: boolean;
  /**
   * OX cycle-3 candidate (G5): skip the robots cache for this evaluation
   * (fresh bounded fetch, not written back). Used by the hybrid browser
   * tier so escalation re-checks robots at attempt time instead of
   * inheriting a possibly stale/evicted static-fetch verdict.
   */
  bypassRobotsCache?: boolean;
}

/** Build the shared destination policy consulted before every page request hop. */
export function createDestinationPolicy(
  config: DestinationPolicyConfig,
  deps: DestinationPolicyDeps = {},
): DestinationPolicyFn {
  return async (
    canonicalUrl: URL,
  ): Promise<{
    allowed: boolean;
    code?: "ROBOTS_DISALLOWED" | "ROBOTS_UNREACHABLE";
    reason?: string;
  }> => {
    try {
      const robots = await fetchRobots(canonicalUrl.origin, {
        useCache: !(deps.bypassRobotsCache ?? false),
        config: { robotsPolicy: config.robotsPolicy },
        path: `${canonicalUrl.pathname}${canonicalUrl.search}`,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        fetchOptions: {
          ...(deps.signal ? { signal: deps.signal } : {}),
          ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
          ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
          ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
          ...(deps.fetchLimits ? { limits: deps.fetchLimits } : {}),
          ...(deps.allowSingleLabelHosts ? { allowSingleLabelHosts: true } : {}),
        },
      });
      if (robots.allowed) return { allowed: true };
      return {
        allowed: false,
        code: robots.status === "unreachable" ? "ROBOTS_UNREACHABLE" : "ROBOTS_DISALLOWED",
        reason: robots.status,
      };
    } catch {
      return { allowed: false, code: "ROBOTS_UNREACHABLE", reason: "policy-error" };
    }
  };
}
