/**
 * Responsibility: Env parsing: limits, egress_mode, robots_policy, post_forms. Deployment config only; no per-request overrides.
 */

export type PostFormsMode = "disabled" | "authorized_only";
export type RobotsPolicy = "fail_closed" | "fail_open_on_unreachable";
export type EgressMode = "allowlist" | "public";

export interface Config {
  serverSecret: string;
  postForms: PostFormsMode;
  robotsPolicy: RobotsPolicy;
  egressMode: EgressMode;
  /** Hostname allowlist for EGRESS_MODE=allowlist (comma-separated, lowercase). */
  egressHosts: string[];
  allowSingleLabelHosts: boolean;
  snapshotTtlSeconds: number;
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
  if (egressMode !== "allowlist" && egressMode !== "public") throw new Error("Invalid EGRESS_MODE");
  const single = requireVar(env, "ALLOW_SINGLE_LABEL_HOSTS");
  if (single !== "true" && single !== "false") throw new Error("Invalid ALLOW_SINGLE_LABEL_HOSTS");
  const ttlRaw = requireVar(env, "SNAPSHOT_TTL_SECONDS");
  const ttl = Number(ttlRaw);
  if (!Number.isFinite(ttl) || !Number.isInteger(ttl) || ttl < 1 || ttl > 3600)
    throw new Error("Invalid SNAPSHOT_TTL_SECONDS");
  // Fail closed: a deployment without SERVER_SECRET cannot sign snapshot/authorization tokens.
  // Never default to "" or a placeholder — throw at load.
  const serverSecret = requireVar(env, "SERVER_SECRET");
  // EGRESS_HOSTS is optional; in allowlist mode an empty list denies every fetch at runtime
  // (documented fail-closed semantics — see README "Open decisions").
  const egressHostsRaw = env["EGRESS_HOSTS"] ?? "";
  const egressHosts = egressHostsRaw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  return {
    serverSecret,
    postForms: postForms as PostFormsMode,
    robotsPolicy: robotsPolicy as RobotsPolicy,
    egressMode: egressMode as EgressMode,
    egressHosts,
    allowSingleLabelHosts: single === "true",
    snapshotTtlSeconds: ttl,
  };
}
