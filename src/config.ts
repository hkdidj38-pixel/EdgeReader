/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Runtime configuration and injected storage and pinned transport.
 */

import type { BodyDecoder } from "./core/body-codec";
import type { DocumentOutputs } from "./core/document";
import type { FetchLimits, TransportFn } from "./core/fetcher";
import type { SnapshotStore } from "./storage/store";

export type PostFormsMode = "disabled" | "authorized_only";
export type RobotsPolicy = "fail_closed" | "fail_open_on_unreachable";
export type EgressMode = "allowlist" | "public";

export interface Config {
  postForms: PostFormsMode;
  robotsPolicy: RobotsPolicy;
  egressMode: EgressMode;
  allowSingleLabelHosts: boolean;
  snapshotTtlSeconds: number;
}

/**
 * Result of a server-controlled browser-fallback attempt (hybrid profile).
 * Replacing the static outputs means the caller persists these instead.
 */
export interface BrowserFallbackResult {
  outputs: DocumentOutputs;
  finalUrl: string;
}

/**
 * Hybrid-profile only: escalates a LOW_CONFIDENCE static result through the
 * server-controlled browser pipeline. Contract:
 *
 * - return null  -> keep the static result unchanged (no limitation added);
 * - return value -> use these outputs (failure results carry
 *   REQUIRES_JAVASCRIPT on top of the static limitations);
 * - throw        -> best-effort: caller keeps the static result unchanged.
 *
 * Never invoked after a security/policy denial (the fetch already failed)
 * and never without a preceding LOW_CONFIDENCE static success. Wired only
 * by the hybrid entrypoint from server environment — never from request
 * input.
 */
export type BrowserFallback = (input: {
  url: string;
  staticOutputs: DocumentOutputs;
  staticFinalUrl: string;
  signal?: AbortSignal;
}) => Promise<BrowserFallbackResult | null>;

/** Deployment variables and runtime wiring. */
export interface Env {
  STORE?: SnapshotStore;
  transportFn?: TransportFn;
  decodeBody?: BodyDecoder;
  fetchLimits?: Partial<FetchLimits>;
  API_KEYS_HASHED: string;
  SERVER_SECRET: string;
  POST_FORMS: string;
  ROBOTS_POLICY: string;
  EGRESS_MODE: string;
  ALLOW_SINGLE_LABEL_HOSTS: string;
  SNAPSHOT_TTL_SECONDS: string;
  /** Hybrid profile: server-injected browser fallback (see BrowserFallback). */
  browserFallback?: BrowserFallback;
  /** Isolation behind browserFallback, for accurate capability reporting. */
  hybridIsolation?: "cgroup_v2" | "hosted-container" | null;
  /** False after a containment cleanup failure. */
  hybridReady?: () => boolean;
}

/** Resolve the injected snapshot store, failing closed if absent. */
export function resolveSnapshotStore(env: Env): SnapshotStore {
  if (env.STORE) return env.STORE;
  throw new Error("Missing snapshot store: set STORE.");
}

export function loadConfig(env: Env): Config {
  return parseConfig(env as unknown as Record<string, string | undefined>);
}

function requireVar(env: Record<string, string | undefined>, key: string): string {
  const v = env[key];
  if (v === undefined || v === "") throw new Error(`Missing env var: ${key}`);
  return v;
}

export function parseConfig(env: Record<string, string | undefined>): Config {
  const postForms = requireVar(env, "POST_FORMS");
  if (postForms !== "disabled" && postForms !== "authorized_only")
    throw new Error("Invalid POST_FORMS");
  const robotsPolicy = requireVar(env, "ROBOTS_POLICY");
  if (robotsPolicy !== "fail_closed" && robotsPolicy !== "fail_open_on_unreachable")
    throw new Error("Invalid ROBOTS_POLICY");
  const egressMode = requireVar(env, "EGRESS_MODE");
  // EDR-006: "allowlist" is not implemented in v1 — no allowlist source (env var, table,
  // or binding) exists and core/fetcher.ts enforces none. Advertising it would create a
  // false security posture, so it is rejected here (fail closed) instead of silently ignored.
  if (egressMode === "allowlist")
    throw new Error(
      'Invalid EGRESS_MODE: "allowlist" is not implemented in v1 (EDR-006). No allowlist ' +
        'source exists and core/fetcher.ts does not enforce one. Use "public"; deploy behind ' +
        "an egress-controlling proxy if you need allowlist-grade egress control.",
    );
  if (egressMode !== "public") throw new Error("Invalid EGRESS_MODE");
  const single = requireVar(env, "ALLOW_SINGLE_LABEL_HOSTS");
  if (single !== "true" && single !== "false") throw new Error("Invalid ALLOW_SINGLE_LABEL_HOSTS");
  const ttlRaw = requireVar(env, "SNAPSHOT_TTL_SECONDS");
  const ttl = Number(ttlRaw);
  if (!Number.isFinite(ttl) || !Number.isInteger(ttl) || ttl < 1 || ttl > 3600)
    throw new Error("Invalid SNAPSHOT_TTL_SECONDS");
  return {
    postForms: postForms as PostFormsMode,
    robotsPolicy: robotsPolicy as RobotsPolicy,
    egressMode: egressMode as EgressMode,
    allowSingleLabelHosts: single === "true",
    snapshotTtlSeconds: ttl,
  };
}
