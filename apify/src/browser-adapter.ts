/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Spawn-boundary adapter to the one-shot Rust browser bridge
 * (apify/browser). Server-controlled gate only: the binary path and allowed
 * hosts come from server environment (EDGEREADER_BROWSER_*), never Actor
 * input. Each attempt is a fresh subprocess with a minimal environment (PATH
 * only, with no inherited secrets). A trusted launcher enters the verified
 * cgroup before it executes the bridge. Teardown is confirmed before the
 * slot is released. Output and execution time are bounded.
 *
 * SECURITY BOUNDARY: the bridge mediates requests and pins validated IPs at
 * connection time. The gate requires explicit hosts and strict containment.
 * Arbitrary-destination browser execution remains disabled.
 */

import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, readFileSync, readdirSync, statSync } from "node:fs";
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

/**
 * Memory containment for each browser attempt. "cgroup" is the supported
 * mode: a per-attempt cgroup v2 directory with memory.max as a hard
 * boundary. "test-process-group" is explicit fixture/test mode without
 * memory containment and must never be selected silently. See
 * browserGateFromEnv.
 */
export type BrowserIsolation =
  | { mode: "cgroup"; root: string; maxMemoryBytes: number; maxPids: number; maxFds: number; useNamespaces: boolean }
  | { mode: "test-process-group"; useNamespaces: boolean };

export interface BrowserGateConfig {
  binaryPath: string;
  allowedHosts: string[];
  /** Require connection-time address validation in the bridge. */
  pinned?: boolean;
  /**
   * Required: every attempt declares its isolation mode. Production
   * gates resolve "cgroup"; fixture tests opt into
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

/** Supported environment configuration always requires cgroup v2. */
function resolveIsolationFromEnv(env: NodeJS.ProcessEnv): BrowserIsolation | null {
  if (env.EDGEREADER_BROWSER_ISOLATION && env.EDGEREADER_BROWSER_ISOLATION !== "cgroup") return null;
  const mib = Number(env.EDGEREADER_BROWSER_MEMORY_MAX_MIB ?? DEFAULT_BROWSER_MEMORY_MAX_MIB);
  if (!Number.isInteger(mib) || mib < 16 || mib > 16_384) return null;
  const maxPids = Number(env.EDGEREADER_BROWSER_MAX_PIDS ?? DEFAULT_MAX_PIDS);
  if (!Number.isInteger(maxPids) || maxPids < 1 || maxPids > 4096) return null;
  const maxFds = Number(env.EDGEREADER_BROWSER_MAX_FDS ?? DEFAULT_MAX_FDS);
  if (!Number.isInteger(maxFds) || maxFds < 1 || maxFds > 65536) return null;
  const useNamespaces = env.EDGEREADER_BROWSER_USE_NAMESPACES === "1";
  return {
    mode: "cgroup",
    root: env.EDGEREADER_CGROUP_ROOT ?? DEFAULT_CGROUP_ROOT,
    maxMemoryBytes: mib * 1024 * 1024,
    maxPids,
    maxFds,
    useNamespaces,
  };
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

// Fixture mode uses a process group only. Supported mode always uses cgroup.kill,
// which also covers descendants that leave the process group.
function liveGroupMembers(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw err;
  }
  // A zombie has terminated and cannot execute or hold resources. Some
  // container init processes do not reap orphaned zombies promptly.
  for (const entry of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z" && Number(fields[2]) === pgid) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  }
  return false;
}

async function confirmGroupGone(pgid: number): Promise<void> {
  const until = Date.now() + 2_000;
  while (liveGroupMembers(pgid)) {
    if (Date.now() >= until) throw new Error("Browser process group remains alive.");
    await new Promise((done) => setTimeout(done, 25));
  }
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
  if (gate.isolation.mode === "cgroup" && !limits.robotsSnapshot) return fail("POLICY_DENIED");
  if (gate.isolation.mode === "cgroup" && (target.port !== "" && !["80", "443"].includes(target.port))) {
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
    enforcePinned: gate.isolation.mode === "cgroup" || gate.pinned === true,
    ...(limits.robotsSnapshot ? { robotsSnapshot: limits.robotsSnapshot } : {}),
  };
  const stdoutCap = limits.maxSerializedBytes + 256 * 1024;

  return await new Promise<BrowserRenderOutcome>((resolve) => {
    let settled = false;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let notifyClose: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;

    const killGroup = (): void => {
      // Strict attempts use the owned cgroup for descendants. Kill only the
      // direct child here, including a launcher that has not joined yet.
      if (group) {
        if (!closed && child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        return;
      }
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
