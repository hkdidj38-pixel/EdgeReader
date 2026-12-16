/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Spawn-boundary adapter to the one-shot Rust browser bridge
 * (apify/browser). Server-controlled gate only: the binary path and allowed
 * hosts come from server environment (EDGEREADER_BROWSER_*), never Actor
 * input. Each attempt is a fresh subprocess with a minimal environment (PATH
 * only — no inherited secrets), no shell, bounded stdout, a hard deadline
 * with SIGKILL, and structured sanitized outcomes. The bridge process exits
 * after each attempt, so no browser process can outlive its attempt.
 *
 * SECURITY BOUNDARY: upstream OxiBrowser cannot pin connections to validated
 * addresses (DNS-precheck TOCTOU, narrower blocklist — see browser/src/main.rs
 * and EVIDENCE). The gate therefore defaults to disabled, and an enabled gate
 * must list fixture hosts explicitly; arbitrary-URL browser execution remains
 * NO-GO until a connection-time enforcement boundary exists.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import {
  createAttemptCgroup,
  DEFAULT_BROWSER_MEMORY_MAX_MIB,
  DEFAULT_CGROUP_ROOT,
  type AttemptCgroup,
} from "./browser-cgroup";

/**
 * Memory containment for each browser attempt. "cgroup" is the supported
 * mode: a per-attempt cgroup v2 directory with memory.max as a hard
 * boundary. "experimental-rss-only" is the explicit fixture/test fallback
 * (RSS fast-kill only) and must never be selected silently — see
 * browserGateFromEnv.
 */
export type BrowserIsolation =
  | { mode: "cgroup"; root: string; maxMemoryBytes: number }
  | { mode: "experimental-rss-only" };

export interface BrowserGateConfig {
  binaryPath: string;
  allowedHosts: string[];
  /**
   * Pinned-enforcement mode (server env EDGEREADER_BROWSER_PINNED=1): the
   * bridge proxy resolves once, classifies every address with the shared
   * classifier table, and dials validated IPs for non-allowlisted hosts.
   * Fixture tier (default) bypasses classification for allowlisted hosts.
   */
  pinned?: boolean;
  /**
   * Required: every attempt declares its isolation mode. Production
   * gates resolve "cgroup"; fixture tests opt into
   * "experimental-rss-only" explicitly. No field = no spawn.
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

/// Hard RSS ceiling for one bridge process (MiB, VmHWM sampled every
/// 25 ms on Linux; best-effort early termination, NOT an allocation
/// boundary — see cycle-5 findings). Sized below typical container
/// limits so a runaway heap is killed by the adapter (structured
/// RESOURCE_LIMIT_EXCEEDED, Node service unaffected) before any
/// cgroup OOM can threaten the orchestrator.
export const MAX_BROWSER_RSS_MIB = 192;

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

/** Isolation mode from server env: null = fail closed (no gate, no spawn). */
function resolveIsolationFromEnv(env: NodeJS.ProcessEnv): BrowserIsolation | null {
  if (env.EDGEREADER_BROWSER_ISOLATION === "rss-only") {
    // RSS-only is reserved for explicitly marked experimental fixture
    // tests — never a silent fallback when cgroup prep fails.
    return env.EDGEREADER_BROWSER_EXPERIMENTAL_FIXTURES === "1"
      ? { mode: "experimental-rss-only" }
      : null;
  }
  const mib = Number(env.EDGEREADER_BROWSER_MEMORY_MAX_MIB ?? DEFAULT_BROWSER_MEMORY_MAX_MIB);
  if (!Number.isInteger(mib) || mib < 16 || mib > 16_384) return null;
  return {
    mode: "cgroup",
    root: env.EDGEREADER_CGROUP_ROOT ?? DEFAULT_CGROUP_ROOT,
    maxMemoryBytes: mib * 1024 * 1024,
  };
}

/**
 * Build the server-side gate from environment. Disabled unless
 * EDGEREADER_BROWSER_ENABLED=1. An enabled gate with no allowlisted hosts
 * refuses every destination (fail closed) without spawning. The isolation
 * mode must also resolve (strict cgroup, or explicitly marked experimental
 * RSS-only) — otherwise the gate stays closed.
 */
export function browserGateFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BrowserGateConfig | null {
  if (env.EDGEREADER_BROWSER_ENABLED !== "1") return null;
  const binaryPath = env.EDGEREADER_BROWSER_BINARY ?? "";
  if (binaryPath === "" || !existsSync(binaryPath)) return null;
  const isolation = resolveIsolationFromEnv(env);
  if (isolation === null) return null;
  const allowedHosts = (env.EDGEREADER_BROWSER_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  return {
    binaryPath,
    allowedHosts,
    isolation,
    ...(env.EDGEREADER_BROWSER_PINNED === "1" ? { pinned: true } : {}),
  };
}

interface BridgeOk {
  version: number;
  status: string;
  finalUrl?: string;
  html?: string;
  elements?: number;
  error?: { code?: string };
}

/** One bounded browser attempt via a fresh bridge subprocess. Never throws. */
export async function attemptBrowserRender(
  url: string,
  gate: BrowserGateConfig,
  limits: BrowserRenderLimits,
  signal?: AbortSignal,
): Promise<BrowserRenderOutcome> {
  if (!gate.pinned && gate.allowedHosts.length === 0) return fail("POLICY_DENIED");
  // Cheap pre-check mirroring the bridge's own (defense in depth, not the boundary).
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return fail("INVALID_URL");
  }
  if (!gate.pinned && !gate.allowedHosts.includes(host)) return fail("POLICY_DENIED");
  if (browserAttemptsInFlight >= MAX_CONCURRENT_BROWSER_ATTEMPTS) {
    return fail("RESOURCE_LIMIT_EXCEEDED");
  }
  browserAttemptsInFlight++;

  const request = {
    version: 1,
    url,
    timeoutMs: limits.timeoutMs,
    maxResponseBytes: limits.maxResponseBytes,
    maxSerializedBytes: limits.maxSerializedBytes,
    maxDomNodes: 20_000,
    maxDepth: 512,
    allowedHosts: gate.allowedHosts,
    enforcePinned: gate.pinned === true,
    ...(limits.robotsSnapshot ? { robotsSnapshot: limits.robotsSnapshot } : {}),
  };
  // JSON overhead over the serialized HTML is bounded by fixed fields.
  const stdoutCap = limits.maxSerializedBytes + 256 * 1024;

  return await new Promise<BrowserRenderOutcome>((resolve) => {
    let settled = false;
    let closed = false;
    let notifyClose: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = (): void => {
      if (rssTimer !== undefined) clearInterval(rssTimer);
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    };
    /**
     * Terminate the whole process GROUP (SIGKILL to -pid) so descendants the
     * bridge may have spawned die with the attempt, then reap the child and
     * remove its per-attempt cgroup (if any) BEFORE resolving. The caller's
     * promise therefore only settles once teardown is complete: no orphaned
     * browser process or cgroup can outlive any termination path (exit,
     * timeout, cancellation, crash).
     */
    const killTree = (): void => {
      if (child !== undefined && child.pid !== undefined && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          // detached spawn made the child a process-group leader, so -pid
          // targets every descendant that has not changed its own group.
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* group already gone */
        }
      }
      if (child !== undefined) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }
    };
    const waitForClose = (): Promise<void> => {
      if (closed || child === undefined) return Promise.resolve();
      return new Promise<void>((r) => {
        notifyClose = r;
        // Bounded: a descendant holding the stdio pipes could delay "close"
        // past the kill; never hang the attempt on it.
        setTimeout(r, 2_000).unref?.();
      });
    };
    const finalize = async (outcome: BrowserRenderOutcome): Promise<void> => {
      killTree();
      await waitForClose();
      let final = outcome;
      if (attemptCg !== null) {
        const cg = attemptCg;
        attemptCg = null;
        // The kernel OOM-kill arrives as a silent SIGKILL (no bridge JSON):
        // attribute it to the structured resource-limit code, never INTERNAL.
        const oom = !outcome.ok && cg.oomKilled();
        await cg.destroy();
        if (oom) final = fail("RESOURCE_LIMIT_EXCEEDED");
      }
      resolve(final);
    };
    const finish = (outcome: BrowserRenderOutcome): void => {
      if (settled) return;
      settled = true;
      browserAttemptsInFlight--;
      cleanup();
      void finalize(outcome);
    };
    let rssTimer: ReturnType<typeof setInterval> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    /** Per-attempt cgroup (strict mode); destroyed inside finalize(). */
    let attemptCg: AttemptCgroup | null = null;
    try {
      // detached: own process group (group kill on teardown); pipes stay
      // attached so the one-shot stdin/stdout protocol is unchanged.
      child = spawn(gate.binaryPath, [], {
        env: { PATH: process.env.PATH ?? "" },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: true,
      });
    } catch {
      finish(fail("INTERNAL"));
      return;
    }
    const spawned = child;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    // EPIPE guard: if the child dies before/while we write its request, the
    // stdin stream emits "error" asynchronously; without a listener that
    // would crash the Node service. The close handler maps the outcome.
    spawned.stdin?.on("error", () => {
      /* handled via close */
    });
    onAbort = (): void => {
      finish(fail("TIMEOUT"));
    };
    timer = setTimeout(() => {
      finish(fail("TIMEOUT"));
    }, limits.timeoutMs + 2_000);
    if (signal) {
      if (signal.aborted) {
        finish(fail("TIMEOUT"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (spawned.pid !== undefined && Number.isInteger(spawned.pid) && spawned.pid > 0) {
      const pid: number = spawned.pid;
      rssTimer = setInterval(() => {
        let fd: number | undefined;
        try {
          // fd-based read of the /proc entry for a spawn-owned numeric
          // pid (never user input): the path cannot traverse because
          // pid is a validated positive integer and the suffix is fixed.
          // codacy-disable-next-line -- spawn-owned validated integer pid; fixed /proc suffix, traversal impossible
          fd = openSync(`/proc/${pid}/status`, "r");
          const buf = Buffer.alloc(8192);
          const n = readSync(fd, buf, 0, buf.length, 0);
          const status = buf.toString("utf8", 0, n);
          const m = /VmHWM:\s+(\d+) kB/.exec(status);
          if (m && Number(m[1]) / 1024 > MAX_BROWSER_RSS_MIB) {
            finish(fail("RESOURCE_LIMIT_EXCEEDED"));
          }
        } catch {
          /* process exited or /proc unavailable: monitor is best-effort */
        } finally {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              /* already closed */
            }
          }
        }
      }, 25);
    }
    spawned.on("error", () => finish(fail("INTERNAL")));
    spawned.stderr?.on("data", () => {
      /* drain and discard: diagnostics never enter outcomes */
    });
    spawned.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > stdoutCap) {
        finish(fail("RESOURCE_LIMIT_EXCEEDED"));
        return;
      }
      chunks.push(chunk);
    });
    spawned.on("close", () => {
      closed = true;
      if (notifyClose) {
        notifyClose();
        notifyClose = undefined;
      }
      if (settled) return;
      let parsed: BridgeOk;
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        const lastLine = text.split("\n").filter(Boolean).pop() ?? "";
        parsed = JSON.parse(lastLine) as BridgeOk;
      } catch {
        finish(fail("INTERNAL"));
        return;
      }
      if (parsed.version !== 1) {
        finish(fail("PROTOCOL_ERROR"));
        return;
      }
      if (parsed.status === "ok" && typeof parsed.finalUrl === "string" && typeof parsed.html === "string") {
        finish({ ok: true, finalUrl: parsed.finalUrl, html: parsed.html, elements: parsed.elements ?? 0 });
        return;
      }
      if (parsed.status === "error") {
        finish(fail(typeof parsed.error?.code === "string" ? parsed.error.code : "INTERNAL"));
        return;
      }
      finish(fail("INTERNAL"));
    });

    // ---- Gate 1 containment ---------------------------------------------
    // The request is written only AFTER the bridge is verified inside its
    // attempt cgroup: no browser work ever runs outside memory.max. The
    // process is stopped during the migration so nothing executes
    // unsupervised between spawn and verification. In experimental
    // RSS-only mode there is no cgroup and the request goes out directly.
    if (gate.isolation.mode === "cgroup") {
      const pid = spawned.pid;
      const alive = spawned.exitCode === null && spawned.signalCode === null && pid !== undefined;
      if (alive) {
        try {
          process.kill(pid, "SIGSTOP");
        } catch {
          /* exited in the meantime; close handler maps the outcome */
        }
        attemptCg = createAttemptCgroup(gate.isolation);
        const contained = attemptCg !== null && pid !== undefined && attemptCg.contain(pid);
        if (!contained) {
          // Two distinct causes, both fail-closed:
          // - the kernel OOM-killed the bridge WHILE charging it into the
          //   cgroup (its resident set already exceeds memory.max): that is
          //   enforcement WORKING -> RESOURCE_LIMIT_EXCEEDED;
          // - the cgroup itself could not be established: -> the fixed
          //   ISOLATION_UNAVAILABLE code (no silent RSS-only downgrade).
          const attachOom = attemptCg !== null && attemptCg.oomKilled();
          finish(fail(attachOom ? "RESOURCE_LIMIT_EXCEEDED" : "ISOLATION_UNAVAILABLE"));
          return;
        }
      }
    }

    try {
      spawned.stdin?.write(`${JSON.stringify(request)}\n`);
      spawned.stdin?.end();
    } catch {
      finish(fail("INTERNAL"));
      return;
    }
    if (attemptCg !== null && spawned.pid !== undefined) {
      try {
        process.kill(spawned.pid, "SIGCONT");
      } catch {
        /* died while stopped; close handler maps the outcome */
      }
    }
  });
}
