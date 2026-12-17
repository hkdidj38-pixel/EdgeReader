/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Hybrid-profile entry logic, kept Actor-free so it can be
 * unit-tested without SDK init:
 *
 * - validateHybridInput: Actor input for the hybrid profile (mode static
 *   or hybrid, default hybrid; same field/URL/output bounds as static).
 * - validateHybridConfig: fail-fast startup validation of the browser
 *   environment (enabled, binary, allowlist, isolation) and the full
 *   containment probe. Throws
 *   HybridConfigError — hybrid execution stays DISABLED rather than
 *   degrading to a weaker boundary.
 */

import { browserGateFromEnv, isBrowserExecutable, type BrowserGateConfig } from "./browser-adapter";
import { probeCgroupIsolation } from "./browser-cgroup";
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
 * cheap checks first, then env gate resolution and the full containment
 * probe (which spawns a rehearsal
 * process). Every failure throws HybridConfigError with the offending
 * knob named — no silent fallback to RSS-only or disabled execution.
 */
export async function validateHybridConfig(env: NodeJS.ProcessEnv = process.env): Promise<BrowserGateConfig> {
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
  const gate = browserGateFromEnv(env);
  if (gate === null) {
    throw new HybridConfigError(
      "Browser isolation configuration is invalid: strict cgroup isolation is required and " +
        "EDGEREADER_BROWSER_MEMORY_MAX_MIB must be an integer between 16 and 16384.",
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
  }
  return gate;
}
