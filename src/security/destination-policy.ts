/**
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
import type { DestinationPolicyFn, TransportFn } from "../core/fetcher";
import { fetchRobots } from "./robots";
import type { SsrfDecision } from "./ssrf";

export interface DestinationPolicyConfig {
  robotsPolicy: string;
}

export interface DestinationPolicyDeps {
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  transportFn?: TransportFn;
  decodeBody?: BodyDecoder;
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
        config: { robotsPolicy: config.robotsPolicy },
        path: `${canonicalUrl.pathname}${canonicalUrl.search}`,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        fetchOptions: {
          ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
          ...(deps.transportFn ? { transportFn: deps.transportFn } : {}),
          ...(deps.decodeBody ? { decodeBody: deps.decodeBody } : {}),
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
