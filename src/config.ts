/**
 * Responsibility: Env parsing: limits, egress_mode, robots_policy, post_forms. Deployment config only; no per-request overrides.
 */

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

/** Worker bindings + vars (wrangler.toml [vars] + secrets + D1). */
export interface Env {
  DB: D1Database;
  API_KEYS_HASHED: string;
  SERVER_SECRET: string;
  POST_FORMS: string;
  ROBOTS_POLICY: string;
  EGRESS_MODE: string;
  ALLOW_SINGLE_LABEL_HOSTS: string;
  SNAPSHOT_TTL_SECONDS: string;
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
