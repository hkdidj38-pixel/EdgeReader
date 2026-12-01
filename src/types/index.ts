/**
 * Responsibility: All shared TypeScript interfaces (AGENT.md §12) plus the Hono environment type.
 */

import type { SsrfFn } from "../core/fetcher";
import type { RateLimiter } from "../security/rate-limit";
import type { RobotsCache } from "../security/robots";

/**
 * Hono environment: deployment bindings from worker-configuration.d.ts (Env) plus the pieces
 * Wrangler does not type-generate: the D1 binding, secrets, and the optional offline
 * test-injection points (`fetchFn`, `ssrfFn`, `robotsCache`). Production deployments never set
 * the injection points; when absent the pipeline uses global fetch, the real node:dns SSRF
 * precheck, and the module-level robots cache.
 */
export type AppEnv = {
  Bindings: Env & {
    DB?: D1Database;
    API_KEYS_HASHED?: string;
    SERVER_SECRET?: string;
    fetchFn?: typeof fetch;
    ssrfFn?: SsrfFn;
    robotsCache?: RobotsCache;
    rateLimiter?: RateLimiter;
  };
  Variables: { principal_hash: string };
};

export type HttpMethod = "GET" | "POST";

export interface CapabilityContract {
  version: string;
  capabilities: Record<string, boolean | string>;
  limits: Record<string, number>;
  ssrf: { guarantee: "none"; mitigations: string[]; residual_risk: string };
  trust: { page_content: "untrusted"; note: string };
}

export interface OpenRequest {
  url: string;
}

export interface Snapshot {
  id: string;
  owner_hash: string;
  source_url: string;
  fetched_at: string;
  expires_at: string;
  markdown: string;
  metadata: PageMetadata;
  actions: ActionRef[];
  limitations: Limitation[];
  truncated: boolean;
}

export interface PageMetadata {
  title?: string;
  description?: string;
  canonical?: string;
  author?: string;
  published_time?: string;
  language?: string;
  site_name?: string;
  trust_level: "untrusted";
  source_url: string;
  encoding_declared?: string;
  encoding_used: string;
}

export interface ActionRef {
  ref: string;
  kind: "link" | "get_form" | "post_form";
  method: HttpMethod;
  target_url: string;
  target_origin: string;
  cross_origin: boolean;
  risk: "low" | "potentially_destructive" | "sensitive_denied";
  fields?: FormField[];
  hash: string;
}

export interface FormField {
  name: string;
  type: string;
  required: boolean;
  readonly: boolean;
  disabled: boolean;
  hidden: boolean;
  default_value?: string;
  options?: string[];
  maxlength?: number;
  pattern?: string;
}

export interface Limitation {
  code: "REQUIRES_JAVASCRIPT" | "REQUIRES_AUTH" | "TRUNCATED" | "CONTENT_TYPE" | "ROBOTS_PARTIAL";
  message: string;
  browser_fallback_available?: boolean;
}

export interface AuthorizationToken {
  token: string;
  snapshot_id: string;
  action_ref: string;
  target_origin: string;
  method: "POST";
  fields_hash: string;
  principal_hash: string;
  expires_at: string;
  used: boolean;
}

export interface ApiError {
  code: string;
  message: string;
  request_id: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}
