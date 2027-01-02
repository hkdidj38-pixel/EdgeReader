/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Spawn-boundary adapter to the one-shot Rust browser bridge
 * (apify/browser). Server-controlled gate only: the binary path and allowed
 * hosts come from server environment (EDGEREADER_BROWSER_*), never Actor
 * input. Each attempt is a fresh subprocess with a minimal environment (PATH
 * only, with no inherited secrets). Two operator-controlled isolation
 * profiles exist: strict "cgroup" (default; a verified per-attempt cgroup v2
 * entered by a trusted launcher before it executes the bridge) and the
 * experimental "hosted-container" (no cgroup delegation; outer container
 * memory limit, detached process-group teardown and best-effort RSS
 * observation — see browser-hosted.ts). "test-process-group" is a fixture
 * mode for hermetic tests only. The profile is never changed silently: an
 * unknown or invalid value disables the gate. Teardown is confirmed before
 * the slot is released. Output and execution time are bounded.
 *
 * SECURITY BOUNDARY: the bridge mediates requests and pins validated IPs at
 * connection time. The gate requires explicit hosts and strict containment.
 * Arbitrary-destination browser execution remains disabled.
 */

import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  createAttemptCgroup,
  spawnContained,
  spawnHardened,
  DEFAULT_BROWSER_MEMORY_MAX_MIB,
  DEFAULT_CGROUP_ROOT,
  DEFAULT_MAX_PIDS,
  DEFAULT_MAX_FDS,
  type AttemptCgroup,
} from "./browser-cgroup";
import {
  confirmGroupGone,
  createHostedMemoryMonitor,
  HOSTED_RSS_SAMPLE_INTERVAL_MS,
  type HostedMemoryObservation,
} from "./browser-hosted";

/** Operator-selectable isolation profiles (EDGEREADER_BROWSER_ISOLATION). */
export const BROWSER_ISOLATION_MODES = ["cgroup", "hosted-container"] as const;

/**
 * Memory containment for each browser attempt.
 *
 * - "cgroup" (default, strict): a per-attempt cgroup v2 directory with
 *   memory.max as a hard boundary and cgroup.kill for descendants.
 * - "hosted-container" (experimental): no cgroup delegation. Memory is
 *   bounded only by the outer Actor container limit; teardown uses the
 *   detached process group; the RSS/VmHWM monitor is best-effort and
 *   optional. Not equivalent to strict containment.
 * - "test-process-group": explicit fixture/test mode without memory
 *   containment; must never be selected from the environment.
 */
export type BrowserIsolation =
  | { mode: "cgroup"; root: string; maxMemoryBytes: number; maxPids: number; maxFds: number; useNamespaces: boolean }
  | {
      mode: "hosted-container";
      maxFds: number;
      useNamespaces: boolean;
      /** Soft threshold in bytes; null disables the best-effort monitor. */
      rssMonitorBytes: number | null;
      /** Overrides the default sample interval (tests/benchmarks). */
      sampleIntervalMs?: number;
    }
  | { mode: "test-process-group"; useNamespaces: boolean };

export interface BrowserGateConfig {
  binaryPath: string;
  allowedHosts: string[];
  /** Require connection-time address validation in the bridge. */
  pinned?: boolean;
  /**
   * Required: every attempt declares its isolation mode. Production
   * gates resolve "cgroup" or "hosted-container"; fixture tests opt into
   * "test-process-group" explicitly. No field = no spawn.
   */
  isolation: BrowserIsolation;
}

export interface BrowserRenderLimits {
  timeoutMs: number;
  maxResponseBytes: number;
  maxSerializedBytes: number;
  /**
   * OX cycle-5 (G5): bounded robots rule snapshot for the target and
   * allowlisted origins, built by the hybrid router from the shared
   * robots engine. The Rust bridge evaluates every browser-generated
   * request against it (fail-closed on snapshot miss). Absent = robots
   * mediation inactive (direct adapter callers/tests only).
   */
  robotsSnapshot?: RobotsSnapshot;
  /**
   * Hosted-container mode only: receives the final best-effort memory
   * observation of the attempt (peak sampled group RSS, leader VmHWM).
   * Never invoked for other isolation modes or when monitoring is off.
   */
  onMemoryObservation?: (observation: HostedMemoryObservation) => void;
}

export interface RobotsOriginSnapshot {
  origin: string;
  allow: string[];
  disallow: string[];
}

export interface RobotsSnapshot {
  v: 1;
  origins: RobotsOriginSnapshot[];
}

export type BrowserRenderOutcome =
  | { ok: true; finalUrl: string; html: string; elements: number }
  | { ok: false; code: string; message: string };

const FIXED_MESSAGES: Record<string, string> = {
  POLICY_DENIED: "Browser destination not allowlisted.",
  RESOURCE_LIMIT_EXCEEDED: "Browser resource limit exceeded.",
  TIMEOUT: "Browser execution timed out.",
  NAVIGATION_FAILED: "Browser navigation failed.",
  SERIALIZE_FAILED: "Browser serialization failed.",
  INVALID_URL: "Invalid URL.",
  PROTOCOL_ERROR: "Browser bridge protocol error.",
  BROWSER_DISABLED: "Browser gate is disabled.",
  ISOLATION_UNAVAILABLE: "Browser memory isolation unavailable.",
  INTERNAL: "Browser bridge failed.",
  TEARDOWN_FAILED: "Browser containment cleanup failed.",
};

/// OX cycle-4 candidate (G6): hard cap on concurrently spawned bridge
/// processes in this Node process. Hybrid batch execution is sequential,
/// so this only bounds hypothetical parallel callers (and future server
/// wiring); excess attempts fail fast with RESOURCE_LIMIT_EXCEEDED
/// instead of queueing unbounded subprocess memory pressure.
export const MAX_CONCURRENT_BROWSER_ATTEMPTS = 1;
let browserAttemptsInFlight = 0;

function fail(code: string): BrowserRenderOutcome {
  return { ok: false, code, message: FIXED_MESSAGES[code] ?? (FIXED_MESSAGES["INTERNAL"] as string) };
}

/** Knobs that configure the per-attempt cgroup boundary; meaningless without one. */
const CGROUP_ONLY_KNOBS = [
  "EDGEREADER_CGROUP_ROOT",
  "EDGEREADER_BROWSER_MEMORY_MAX_MIB",
  "EDGEREADER_BROWSER_MAX_PIDS",
] as const;

function boundedInteger(raw: string | undefined, fallback: number, min: number, max: number): number | null {
  const value = Number(raw ?? fallback);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function resolveMaxFds(env: NodeJS.ProcessEnv): number | null {
  return boundedInteger(env.EDGEREADER_BROWSER_MAX_FDS, DEFAULT_MAX_FDS, 1, 65_536);
}

/** Strict profile: a per-attempt cgroup v2 with a hard memory boundary. */
function resolveCgroupIsolation(env: NodeJS.ProcessEnv): BrowserIsolation | null {
  const mib = boundedInteger(env.EDGEREADER_BROWSER_MEMORY_MAX_MIB, DEFAULT_BROWSER_MEMORY_MAX_MIB, 16, 16_384);
  if (mib === null) return null;
  const maxPids = boundedInteger(env.EDGEREADER_BROWSER_MAX_PIDS, DEFAULT_MAX_PIDS, 1, 4096);
  if (maxPids === null) return null;
  const maxFds = resolveMaxFds(env);
  if (maxFds === null) return null;
  return {
    mode: "cgroup",
    root: env.EDGEREADER_CGROUP_ROOT ?? DEFAULT_CGROUP_ROOT,
    maxMemoryBytes: mib * 1024 * 1024,
    maxPids,
    maxFds,
    useNamespaces: env.EDGEREADER_BROWSER_USE_NAMESPACES === "1",
  };
}

/**
 * Experimental profile: no cgroup access at all. Knobs that would imply a
 * per-attempt kernel boundary are rejected rather than ignored, so an
 * operator cannot believe memory.max, pids.max or a cgroup root is in force.
 */
function resolveHostedContainerIsolation(env: NodeJS.ProcessEnv): BrowserIsolation | null {
  for (const knob of CGROUP_ONLY_KNOBS) {
    if (env[knob] !== undefined && env[knob] !== "") return null;
  }
  const maxFds = resolveMaxFds(env);
  if (maxFds === null) return null;
  let rssMonitorBytes: number | null = null;
  if (env.EDGEREADER_BROWSER_RSS_MONITOR_MIB !== undefined && env.EDGEREADER_BROWSER_RSS_MONITOR_MIB !== "") {
    const mib = boundedInteger(env.EDGEREADER_BROWSER_RSS_MONITOR_MIB, Number.NaN, 16, 16_384);
    if (mib === null) return null;
    rssMonitorBytes = mib * 1024 * 1024;
  }
  return {
    mode: "hosted-container",
    maxFds,
    useNamespaces: env.EDGEREADER_BROWSER_USE_NAMESPACES === "1",
    rssMonitorBytes,
  };
}

/**
 * The operator selects the profile explicitly. Unset means strict cgroup
 * isolation; any other value must name a supported profile exactly. The
 * profile is never downgraded: a cgroup configuration that cannot be
 * established fails closed instead of becoming hosted-container.
 */
function resolveIsolationFromEnv(env: NodeJS.ProcessEnv): BrowserIsolation | null {
  const requested = env.EDGEREADER_BROWSER_ISOLATION;
  if (requested === undefined || requested === "") return resolveCgroupIsolation(env);
  if (requested === "cgroup") return resolveCgroupIsolation(env);
  if (requested === "hosted-container") return resolveHostedContainerIsolation(env);
  return null;
}

/** Check the operator-supplied executable before starting the hybrid service. */
export function isBrowserExecutable(path: string): boolean {
  if (!isAbsolute(path)) return false;
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve operator configuration. An explicit host list is always required. */
export function browserGateFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BrowserGateConfig | null {
  if (env.EDGEREADER_BROWSER_ENABLED !== "1") return null;
  const binaryPath = env.EDGEREADER_BROWSER_BINARY ?? "";
  if (!isBrowserExecutable(binaryPath)) return null;
  const isolation = resolveIsolationFromEnv(env);
  if (isolation === null) return null;
  const allowedHosts = [...new Set((env.EDGEREADER_BROWSER_ALLOWED_HOSTS ?? "")
    .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean))];
  if (allowedHosts.length === 0) return null;
  return { binaryPath, allowedHosts, isolation, pinned: true };
}

interface BridgeOk {
  version: number;
  status: string;
  finalUrl?: string;
  html?: string;
  elements?: number;
  error?: { code?: string };
}

/** A failed cleanup disables all further attempts in this process. */
let containmentHealthy = true;
export function browserContainmentHealthy(): boolean {
  return containmentHealthy;
}

/** Strict network policy applies to both operator profiles; only the fixture mode relaxes it. */
function hasStrictNetworkPolicy(isolation: BrowserIsolation): boolean {
  return isolation.mode === "cgroup" || isolation.mode === "hosted-container";
}

/** One bounded browser attempt via a fresh subprocess. Never throws. */
export async function attemptBrowserRender(
  url: string,
  gate: BrowserGateConfig,
  limits: BrowserRenderLimits,
  signal?: AbortSignal,
): Promise<BrowserRenderOutcome> {
  if (!containmentHealthy) return fail("TEARDOWN_FAILED");
  // Cancellation before launch: do not create a cgroup or spawn a process.
  if (signal?.aborted) return fail("TIMEOUT");
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return fail("INVALID_URL");
  }
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password ||
      !gate.allowedHosts.includes(host)) return fail("POLICY_DENIED");
  const strict = hasStrictNetworkPolicy(gate.isolation);
  if (strict && !limits.robotsSnapshot) return fail("POLICY_DENIED");
  if (strict && target.port !== "" && !["80", "443"].includes(target.port)) {
    return fail("POLICY_DENIED");
  }
  if (browserAttemptsInFlight >= MAX_CONCURRENT_BROWSER_ATTEMPTS) return fail("RESOURCE_LIMIT_EXCEEDED");
  browserAttemptsInFlight++;

  let group: AttemptCgroup | null = null;
  try {
    if (gate.isolation.mode === "cgroup") {
      group = createAttemptCgroup(gate.isolation);
      if (!group) {
        browserAttemptsInFlight--;
        return fail("ISOLATION_UNAVAILABLE");
      }
    }
  } catch {
    containmentHealthy = false;
    browserAttemptsInFlight--;
    console.error(JSON.stringify({ event: "browser-teardown-failed" }));
    return fail("TEARDOWN_FAILED");
  }

  const request = {
    version: 1, url, timeoutMs: limits.timeoutMs,
    maxResponseBytes: limits.maxResponseBytes, maxSerializedBytes: limits.maxSerializedBytes,
    maxDomNodes: 20_000, maxDepth: 512, allowedHosts: gate.allowedHosts,
    // Strict runs validate every connection, including allowlisted hosts.
    enforcePinned: strict || gate.pinned === true,
    ...(limits.robotsSnapshot ? { robotsSnapshot: limits.robotsSnapshot } : {}),
  };
  const stdoutCap = limits.maxSerializedBytes + 256 * 1024;
  const hosted = gate.isolation.mode === "hosted-container" ? gate.isolation : null;

  return await new Promise<BrowserRenderOutcome>((resolve) => {
    let settled = false;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let notifyClose: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    let monitor: ReturnType<typeof createHostedMemoryMonitor> | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;

    const killGroup = (): void => {
      // Strict attempts use the owned cgroup for descendants. Kill only the
      // direct child here, including a launcher that has not joined yet.
      if (group) {
        if (!closed && child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        return;
      }
      // Hosted-container and fixture attempts own a detached process group.
      const pid = child?.pid;
      if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;
      try { process.kill(-pid, "SIGKILL"); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    };
    const waitForClose = async (): Promise<void> => {
      if (closed || !child) return;
      await new Promise<void>((done, reject) => {
        const deadline = setTimeout(() => { reject(new Error("Browser did not close.")); }, 2_000);
        notifyClose = () => { clearTimeout(deadline); done(); };
      });
    };
    const finish = (outcome: BrowserRenderOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      monitor?.stop();
      try { if (monitor) limits.onMemoryObservation?.(monitor.observation()); } catch { /* diagnostic only */ }
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      void (async () => {
        let result = outcome;
        let cleanupFailed = false;
        let oom = false;
        // Attempt every cleanup step even if an earlier one fails.
        try { oom = group?.oomKilled() ?? false; } catch { cleanupFailed = true; }
        try { killGroup(); } catch { cleanupFailed = true; }
        try { if (group) await group.destroy(); } catch { cleanupFailed = true; }
        try { await waitForClose(); } catch { cleanupFailed = true; }
        try {
          if (!group && child?.pid !== undefined) await confirmGroupGone(child.pid);
        } catch { cleanupFailed = true; }
        if (cleanupFailed || !containmentHealthy) {
          containmentHealthy = false;
          console.error(JSON.stringify({ event: "browser-teardown-failed" }));
          result = fail("TEARDOWN_FAILED");
        } else if (oom) {
          result = fail("RESOURCE_LIMIT_EXCEEDED");
        }
        // Keep the slot until teardown is confirmed or the circuit is closed.
        browserAttemptsInFlight--;
        resolve(result);
      })();
    };

    try {
      let spawnResult: ChildProcessWithoutNullStreams | null = null;
      if (group) {
        // group is only created for cgroup isolation mode
        const cfg = gate.isolation as { mode: "cgroup"; maxFds: number; useNamespaces: boolean };
        spawnResult = spawnContained(group, gate.binaryPath, [], {
          maxFds: cfg.maxFds,
          useNamespaces: cfg.useNamespaces,
        });
      } else if (hosted) {
        // Hosted-container mode: no cgroup. Same NNP + capability + FD
        // hardening as strict mode, in a detached process group.
        spawnResult = spawnHardened(gate.binaryPath, [], {
          maxFds: hosted.maxFds,
          useNamespaces: hosted.useNamespaces,
        });
      } else {
        // test-process-group mode: still apply NNP + capability + FD hardening
        spawnResult = spawnHardened(gate.binaryPath, [], {
          maxFds: DEFAULT_MAX_FDS,
          useNamespaces: gate.isolation.useNamespaces,
        });
      }
      if (!spawnResult) {
        // Required launcher facility unavailable: fail closed through the single
        // cleanup path so any created cgroup is destroyed, the slot is released,
        // and the promise always settles.
        console.error(JSON.stringify({ event: "browser-isolation-unavailable", reason: "launcher-unavailable" }));
        finish(fail("ISOLATION_UNAVAILABLE"));
        return;
      }
      child = spawnResult;
    } catch {
      finish(fail("INTERNAL"));
      return;
    }
    const thresholdBytes = hosted?.rssMonitorBytes ?? null;
    if (hosted && thresholdBytes !== null && child.pid !== undefined) {
      // Best-effort only: sampled RSS/VmHWM of the process group. A spike
      // between samples or a descendant outside the group is not observed.
      monitor = createHostedMemoryMonitor(
        child.pid,
        thresholdBytes,
        hosted.sampleIntervalMs ?? HOSTED_RSS_SAMPLE_INTERVAL_MS,
        (observation) => {
          console.error(JSON.stringify({
            event: "browser-memory-threshold",
            classification: "best-effort",
            observedBytes: Math.max(observation.peakRssBytes, observation.peakHwmBytes),
            thresholdBytes,
          }));
          finish(fail("RESOURCE_LIMIT_EXCEEDED"));
        },
      );
    }
    const spawned = child;
    const onProcessError = (error: NodeJS.ErrnoException): void => {
      const code = error.code === "ENOMEM" ? "RESOURCE_LIMIT_EXCEEDED" : "INTERNAL";
      finish(fail(code));
    };
    spawned.on("error", onProcessError);
    spawned.stdin?.on("error", onProcessError);
    spawned.stderr?.on("error", onProcessError);
    spawned.stderr?.resume();
    spawned.stdout?.on("error", onProcessError);
    spawned.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > stdoutCap) { finish(fail("RESOURCE_LIMIT_EXCEEDED")); return; }
      chunks.push(chunk);
    });
    // A descendant may hold the pipes open. Kill it as soon as the leader
    // exits, then wait for close to drain the remaining output.
    spawned.on("exit", () => {
      if (settled) return;
      try {
        killGroup();
        group?.requestKill();
      } catch {
        containmentHealthy = false;
        finish(fail("TEARDOWN_FAILED"));
      }
    });
    spawned.on("close", (code) => {
      closed = true;
      notifyClose?.();
      if (settled) return;
      if (group && code === 125) { finish(fail("ISOLATION_UNAVAILABLE")); return; }
      if (code !== 0) { finish(fail("INTERNAL")); return; }
      let parsed: BridgeOk;
      try {
        const line = Buffer.concat(chunks).toString("utf8").trim().split("\n").filter(Boolean).pop() ?? "";
        const value: unknown = JSON.parse(line);
        if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 1) {
          finish(fail("PROTOCOL_ERROR"));
          return;
        }
        parsed = value as BridgeOk;
      } catch {
        finish(fail("INTERNAL")); return;
      }
      if (parsed.status === "ok" && typeof parsed.finalUrl === "string" && typeof parsed.html === "string") {
        finish({ ok: true, finalUrl: parsed.finalUrl, html: parsed.html, elements: parsed.elements ?? 0 });
      } else if (parsed.status === "error" && typeof parsed.error?.code === "string" &&
                 Object.hasOwn(FIXED_MESSAGES, parsed.error.code)) {
        finish(fail(parsed.error.code));
      } else {
        finish(fail("INTERNAL"));
      }
    });

    onAbort = () => { finish(fail("TIMEOUT")); };
    timer = setTimeout(() => { finish(fail("TIMEOUT")); }, limits.timeoutMs + 2_000);
    // All process and stream handlers are registered before cancellation.
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
    }
    try {
      spawned.stdin?.end(`${JSON.stringify(request)}\n`);
    } catch {
      finish(fail("INTERNAL"));
    }
  });
}
