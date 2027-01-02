/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Hybrid-profile entry logic, kept Actor-free so it can be
 * unit-tested without SDK init:
 *
 * - validateHybridInput: Actor input for the hybrid profile (mode static
 *   or hybrid, default hybrid; same field/URL/output bounds as static).
 * - validateHybridConfig: fail-fast startup validation of the browser
 *   environment (enabled, binary, allowlist, isolation) and the profile's
 *   containment rehearsal — the full cgroup probe for strict "cgroup"
 *   isolation, or the hardened-launcher and process-group teardown probe
 *   plus outer memory limit check for the experimental "hosted-container"
 *   profile. Throws HybridConfigError — hybrid execution stays DISABLED
 *   rather than degrading to a weaker boundary, and the profile is never
 *   changed automatically.
 */

import { browserGateFromEnv, BROWSER_ISOLATION_MODES, isBrowserExecutable, type BrowserGateConfig } from "./browser-adapter";
import { probeCgroupIsolation } from "./browser-cgroup";
import { probeHostedIsolation, resolveOuterMemoryLimit } from "./browser-hosted";
import { validateBatchInput, type StaticBatchInput } from "./router";

/** Startup configuration problem: hybrid execution must not start. */
export class HybridConfigError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "HybridConfigError";
    this.reason = reason;
  }
}

/**
 * Minimum outer container memory for hosted-container mode. This profile has
 * no per-attempt memory isolation, so a bridge excursion reaches the container
 * OOM killer directly; the value is the measured recommendation in
 * docs/engineering/HOSTED-CONTAINER-MEMORY.md, not the 256 MiB Actor minimum
 * that applies to the static and strict-cgroup profiles.
 */
export const MIN_HOSTED_CONTAINER_MEMORY_MIB = 512;

export interface HybridConfigDeps {
  /** Overrides read-only outer memory limit detection (tests only). */
  detectOuterMemoryLimit?: () => { bytes: number; source: "cgroup-v2" | "cgroup-v1" } | null;
}

/** Validate hybrid Actor input (accepts static and hybrid modes). */
export function validateHybridInput(raw: unknown): StaticBatchInput {
  return validateBatchInput(raw, {
    allowedModes: ["static", "hybrid"],
    defaultMode: "hybrid",
    modeErrorMessage: "Unsupported execution mode: this profile accepts static or hybrid.",
  });
}

/**
 * Resolve and verify the browser gate for this run. Order is deliberate:
 * cheap checks first, then env gate resolution and the profile's
 * containment rehearsal (which spawns a rehearsal process). Every failure
 * throws HybridConfigError with the offending knob named — no silent
 * fallback to RSS-only, hosted-container or disabled execution.
 */
export async function validateHybridConfig(
  env: NodeJS.ProcessEnv = process.env,
  deps: HybridConfigDeps = {},
): Promise<BrowserGateConfig> {
  if (env.EDGEREADER_BROWSER_ENABLED !== "1") {
    throw new HybridConfigError("EDGEREADER_BROWSER_ENABLED=1 is required for hybrid execution.");
  }
  const binaryPath = env.EDGEREADER_BROWSER_BINARY ?? "";
  if (!isBrowserExecutable(binaryPath)) {
    throw new HybridConfigError("EDGEREADER_BROWSER_BINARY must point to an existing executable.");
  }
  const allowlist = (env.EDGEREADER_BROWSER_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
  if (allowlist.length === 0) {
    throw new HybridConfigError(
      "EDGEREADER_BROWSER_ALLOWED_HOSTS must list at least one host.",
    );
  }
  const requested = env.EDGEREADER_BROWSER_ISOLATION;
  if (requested !== undefined && requested !== "" && !(BROWSER_ISOLATION_MODES as readonly string[]).includes(requested)) {
    throw new HybridConfigError(
      "EDGEREADER_BROWSER_ISOLATION must be 'cgroup' (strict cgroup isolation, the default) or " +
        "'hosted-container' (experimental); the configured value is not a supported profile and the " +
        "profile is never changed automatically.",
    );
  }
  const gate = browserGateFromEnv(env);
  if (gate === null) {
    throw new HybridConfigError(
      "Browser isolation configuration is invalid: strict cgroup isolation requires " +
        "EDGEREADER_BROWSER_MEMORY_MAX_MIB to be an integer between 16 and 16384 and valid " +
        "EDGEREADER_BROWSER_MAX_PIDS/EDGEREADER_BROWSER_MAX_FDS; hosted-container isolation rejects " +
        "EDGEREADER_CGROUP_ROOT, EDGEREADER_BROWSER_MEMORY_MAX_MIB and EDGEREADER_BROWSER_MAX_PIDS " +
        "and requires EDGEREADER_BROWSER_RSS_MONITOR_MIB, when set, to be an integer between 16 and 16384.",
    );
  }
  if (gate.isolation.mode === "cgroup") {
    // Full rehearsal: prepare, launch inside the group, verify, tear down. Failure here
    // means strict isolation cannot be established on this host.
    if (!(await probeCgroupIsolation(gate.isolation))) {
      throw new HybridConfigError(
        "cgroup memory isolation unavailable; " +
          "delegate a writable cgroup v2 subtree with the memory controller; " +
          "hybrid requires strict containment.",
      );
    }
    return gate;
  }
  if (gate.isolation.mode === "test-process-group") return gate;
  // Experimental hosted-container profile: no cgroup delegation is used or
  // probed. Memory protection is the outer Actor container limit, which must
  // exist: detected read-only from the kernel, or declared by the operator
  // when detection cannot see one. A declaration is an operator assertion and
  // is reported as such; it is never presented as a detected kernel limit.
  const hosted = gate.isolation;
  const outer = resolveOuterMemoryLimit(env, deps.detectOuterMemoryLimit);
  if (outer === null) {
    throw new HybridConfigError(
      "hosted-container isolation requires a finite outer container memory limit; none was detected. " +
        "Set EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB to the Actor memory limit (an operator " +
        "declaration, not a kernel-verified limit), or use EDGEREADER_BROWSER_ISOLATION=cgroup on a " +
        "host with delegated cgroup v2.",
    );
  }
  if (outer.bytes < MIN_HOSTED_CONTAINER_MEMORY_MIB * 1024 * 1024) {
    throw new HybridConfigError(
      `hosted-container isolation requires an outer container memory limit of at least ` +
        `${MIN_HOSTED_CONTAINER_MEMORY_MIB} MiB (Actor memory / EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB).`,
    );
  }
  if (!(await probeHostedIsolation(hosted))) {
    throw new HybridConfigError(
      "hosted-container isolation unavailable: the hardened launcher (setpriv, prlimit) or " +
        "bounded process-group teardown could not be verified on this host.",
    );
  }
  if (outer.declaredBytes !== null && outer.detectedBytes !== null && outer.declaredBytes !== outer.detectedBytes) {
    console.error(JSON.stringify({
      event: "hybrid-hosted-limit-mismatch",
      declaredBytes: outer.declaredBytes,
      detectedBytes: outer.detectedBytes,
      inForceBytes: outer.bytes,
    }));
  }
  console.log(JSON.stringify({
    event: "hybrid-hosted-container",
    classification: "experimental",
    outerMemoryLimitBytes: outer.bytes,
    outerMemoryLimitSource: outer.source,
    outerMemoryLimitDetectedBytes: outer.detectedBytes,
    outerMemoryLimitDeclaredBytes: outer.declaredBytes,
  }));
  return gate;
}
