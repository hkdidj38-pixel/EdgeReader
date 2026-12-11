/**
 * Responsibility: Env parsing: limits, egress_mode, robots_policy, post_forms. Deployment config only; no per-request overrides.
 * Also carries the runtime-neutral storage/transport wiring: the Worker sets
 * `DB` (D1); the Apify Node.js runtime sets `STORE` plus an injected pinned
 * transport/decoder and the 1 MiB fetch profile instead. Never request-derived.
 */

import type { BodyDecoder } from "./core/body-codec";
import type { FetchLimits, TransportFn } from "./core/fetcher";
import { createD1SnapshotStore } from "./storage/snapshots";
import type { D1DatabaseLike, SnapshotStore } from "./storage/store";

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

/** Deployment vars + runtime wiring. Worker: DB binding. Node.js: STORE + transportFn/decodeBody/fetchLimits. */
export interface Env {
  DB?: D1DatabaseLike;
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
}

/** Resolve the snapshot store: explicit Node.js STORE wins; otherwise wrap the Worker D1 binding. */
export function resolveSnapshotStore(env: Env): SnapshotStore {
  if (env.STORE) return env.STORE;
  if (env.DB) return createD1SnapshotStore(env.DB);
  throw new Error("Missing snapshot store: set STORE (Node.js) or DB (Worker D1).");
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
