/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: All shared TypeScript interfaces (AGENT.md §12).
 */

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
  label?: string;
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
  code:
    | "REQUIRES_JAVASCRIPT"
    | "REQUIRES_AUTH"
    | "TRUNCATED"
    | "CONTENT_TYPE"
    | "ROBOTS_PARTIAL"
    | "LOW_CONFIDENCE";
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
