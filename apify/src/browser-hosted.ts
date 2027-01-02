/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Experimental hosted-container isolation profile — the
 * controls that remain available when the hosting platform grants no writable
 * cgroup v2 delegation. Memory is bounded only by the outer Actor container
 * limit (there is no per-attempt memory isolation); teardown relies on the
 * detached process group with bounded confirmation; RSS/VmHWM observation is
 * explicitly best-effort. This module never writes a cgroup control file and
 * never creates, migrates or removes a cgroup.
 *
 * SECURITY BOUNDARY: this profile is NOT equivalent to strict cgroup
 * containment. A process group does not confine descendants that call
 * setsid() or otherwise leave the group. A browser that exhausts memory is
 * handled by the kernel OOM killer of the containing cgroup, which may
 * terminate the Node service or the entire Actor. See BOUNDARIES.md.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { spawnHardened } from "./browser-cgroup";

/** cgroup v2 mount point; only read for outer-limit detection. */
const CGROUP_MOUNT = "/sys/fs/cgroup";
/** Limits at or above this size are treated as "no limit" (v1 reports ~2^63). */
const UNLIMITED_BYTES = 1024 * 1024 * 1024 * 1024;
/** Default interval between best-effort RSS samples. */
export const HOSTED_RSS_SAMPLE_INTERVAL_MS = 50;
/** Bounded wait for a killed process group to disappear. */
export const HOSTED_TEARDOWN_GRACE_MS = 2_000;

export interface HostedMemorySample {
  /** Sum of current RSS over live (non-zombie) members of the group, in bytes. */
  rssBytes: number;
  /** VmHWM (peak RSS) of the group leader, in bytes; 0 when unavailable. */
  leaderHwmBytes: number;
  members: number;
}

export interface HostedMemoryObservation {
  peakRssBytes: number;
  peakHwmBytes: number;
  samples: number;
  breached: boolean;
}

/** Read a fixed /proc status field in KiB. Only VmRSS and VmHWM are supported. */
function statusKiB(status: string, field: "VmRSS" | "VmHWM"): number {
  const match = (field === "VmRSS" ? /^VmRSS:\s+(\d+) kB$/m : /^VmHWM:\s+(\d+) kB$/m).exec(status);
  return match?.[1] ? Number(match[1]) * 1024 : 0;
}

/**
 * Build the path of a proc file for a numeric PID. Trust boundary: callers
 * pass entries read from /proc; only decimal PID directories are accepted,
 * so the path can never traverse outside /proc.
 */
function procPidFile(entry: string, file: "stat" | "status"): string | null {
  if (!/^[1-9][0-9]*$/.test(entry)) return null;
  return join("/proc", entry, file);
}

/** True when any live (non-zombie) process belongs to process group `pgid`. */
export function liveGroupMembers(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw err;
  }
  // A zombie has terminated and cannot execute or hold resources. Some
  // container init processes do not reap orphaned zombies promptly.
  for (const entry of readdirSync("/proc")) {
    const statPath = procPidFile(entry, "stat");
    if (statPath === null) continue;
    try {
      // nosemgrep -- validated: decimal PID directory under /proc, fixed stat filename.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated numeric PID path
      const stat = readFileSync(statPath, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z" && Number(fields[2]) === pgid) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH") throw err;
    }
  }
  return false;
}

/** Resolve when no live member of the group remains; reject after the bounded grace. */
export async function confirmGroupGone(pgid: number): Promise<void> {
  const until = Date.now() + HOSTED_TEARDOWN_GRACE_MS;
  while (liveGroupMembers(pgid)) {
    if (Date.now() >= until) throw new Error("Browser process group remains alive.");
    await new Promise((done) => setTimeout(done, 25));
  }
}

/**
 * Best-effort RSS sample of a process group. Members are discovered through
 * /proc on every call, so a descendant that leaves the group is no longer
 * counted and a short spike between samples is only visible through the
 * leader's VmHWM. Returns null when /proc cannot be read.
 */
export function readProcessGroupRss(pgid: number): HostedMemorySample | null {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return null;
  let rssBytes = 0;
  let leaderHwmBytes = 0;
  let members = 0;
  try {
    for (const entry of readdirSync("/proc")) {
      const statPath = procPidFile(entry, "stat");
      const statusPath = procPidFile(entry, "status");
      if (statPath === null || statusPath === null) continue;
      try {
        // nosemgrep -- validated: decimal PID directory under /proc, fixed stat filename.
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated numeric PID path
        const stat = readFileSync(statPath, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (fields[0] === "Z" || Number(fields[2]) !== pgid) continue;
        // nosemgrep -- validated: decimal PID directory under /proc, fixed status filename.
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated numeric PID path
        const status = readFileSync(statusPath, "utf8");
        rssBytes += statusKiB(status, "VmRSS");
        if (Number(entry) === pgid) leaderHwmBytes = statusKiB(status, "VmHWM");
        members++;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ESRCH") throw err;
      }
    }
  } catch {
    return null;
  }
  return { rssBytes, leaderHwmBytes, members };
}

/**
 * Optional best-effort memory observation for one hosted attempt. The
 * callback fires once when the observed peak exceeds `thresholdBytes`; the
 * caller decides how to terminate the attempt. This is NOT a hard limit: the
 * kernel enforces nothing here, sampling can miss spikes, and processes that
 * leave the group are not observed.
 */
export function createHostedMemoryMonitor(
  pgid: number,
  thresholdBytes: number,
  intervalMs: number,
  onBreach: (observation: HostedMemoryObservation) => void,
): { stop(): void; observation(): HostedMemoryObservation } {
  let peakRssBytes = 0;
  let peakHwmBytes = 0;
  let samples = 0;
  let breached = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const observation = (): HostedMemoryObservation => ({ peakRssBytes, peakHwmBytes, samples, breached });
  const stop = (): void => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const sample = (): void => {
    if (stopped) return;
    let current: HostedMemorySample | null;
    try {
      current = readProcessGroupRss(pgid);
    } catch {
      return;
    }
    if (!current) return;
    samples++;
    peakRssBytes = Math.max(peakRssBytes, current.rssBytes);
    peakHwmBytes = Math.max(peakHwmBytes, current.leaderHwmBytes);
    if (peakRssBytes > thresholdBytes || peakHwmBytes > thresholdBytes) {
      breached = true;
      stop();
      onBreach(observation());
    }
  };
  timer = setInterval(sample, intervalMs);
  timer.unref();
  // The first sample runs after the caller has bound the monitor, so a breach
  // callback never races the construction.
  setImmediate(sample);
  return { stop, observation };
}

export interface OuterMemoryLimit {
  /** Limit in force: the smaller of a kernel-detected limit and an operator declaration. */
  bytes: number;
  /**
   * Where the value in force comes from. "declared" is an operator assertion
   * and is never reported as a kernel-detected limit.
   */
  source: "declared" | "cgroup-v2" | "cgroup-v1";
  /** Kernel-detected limit when detection found one; null when nothing was detected. */
  detectedBytes: number | null;
  /** Operator declaration when one was provided; null otherwise. */
  declaredBytes: number | null;
}

/** Parse the text of a finite cgroup limit file. Returns null for max, empty or invalid. */
export function readFiniteLimitText(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "max" || trimmed === "") return null;
  const bytes = Number(trimmed);
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes >= UNLIMITED_BYTES) return null;
  return bytes;
}

/** Only canonical absolute cgroup paths without traversal segments are read. */
function isSafeCgroupDir(dir: string): boolean {
  return isAbsolute(dir) && !dir.includes("\0") && !dir.split("/").includes("..");
}

export interface CgroupMount {
  mountPoint: string;
  root: string;
}

export type CgroupLimitFile = "memory.max" | "memory.limit_in_bytes";

/** Decode the \040-style escapes that the kernel uses in mountinfo fields. */
export function decodeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/**
 * Parse /proc/self/mountinfo text and return the actual cgroup mount points
 * for v2 and the v1 memory controller. Returns null fields when the relevant
 * controller is not mounted.
 */
export function parseCgroupMounts(mountinfo: string): { v2: CgroupMount | null; v1Memory: CgroupMount | null } {
  let v2: CgroupMount | null = null;
  let v1Memory: CgroupMount | null = null;
  for (const rawLine of mountinfo.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const sepIndex = line.indexOf(" - ");
    if (sepIndex < 0) continue;
    const left = line.slice(0, sepIndex).split(/\s+/);
    const right = line.slice(sepIndex + 3).split(/\s+/);
    if (left.length < 5 || right.length < 1) continue;
    const root = decodeMountField(left[3] ?? "/");
    const mountPoint = decodeMountField(left[4] ?? "");
    const fsType = right[0] ?? "";
    const superOpts = right.length >= 3 ? (right[2] ?? "") : "";
    const mountOpts = left.length >= 6 ? (left[5] ?? "") : "";
    if (mountPoint === "") continue;
    if (fsType === "cgroup2") {
      if (v2 === null) v2 = { mountPoint, root: root === "" ? "/" : root };
    } else if (fsType === "cgroup") {
      const opts = `${superOpts} ${mountOpts}`;
      if (/\bmemory\b/.test(opts) && v1Memory === null) {
        v1Memory = { mountPoint, root: root === "" ? "/" : root };
      }
    }
  }
  return { v2, v1Memory };
}

/** Parse /proc/self/cgroup text into the v2 path and the v1 memory-controller path. */
export function parseOwnCgroup(content: string): { v2: string | null; v1Memory: string | null } {
  let v2: string | null = null;
  let v1Memory: string | null = null;
  for (const line of content.split("\n")) {
    if (line.startsWith("0::")) {
      if (v2 === null) {
        const rel = line.slice(3).trim();
        v2 = rel === "" ? "/" : rel;
      }
      continue;
    }
    const first = line.indexOf(":");
    if (first < 0) continue;
    const second = line.indexOf(":", first + 1);
    if (second < 0) continue;
    const controllers = line.slice(first + 1, second).split(",");
    if (!controllers.includes("memory")) continue;
    const rel = line.slice(second + 1).trim();
    if (v1Memory === null) v1Memory = rel === "" ? "/" : rel;
  }
  return { v2, v1Memory };
}

/** Strip the mount's root prefix from an own-cgroup relative path. */
export function relativeToMount(ownRel: string, mountRoot: string): string {
  const root = mountRoot === "/" ? "" : mountRoot.replace(/\/+$/, "");
  if (root !== "" && (ownRel === root || ownRel.startsWith(`${root}/`))) {
    const rest = ownRel.slice(root.length);
    return rest === "" ? "/" : rest;
  }
  return ownRel === "" ? "/" : ownRel;
}

/** Ancestor directories from deepest to shallowest, including the mount root. */
export function ancestorDirs(base: string, rel: string): string[] {
  const segments = (rel === "/" ? "" : rel).split("/").filter((s) => s !== "" && s !== ".");
  // Reject traversal segments instead of resolving outside the mount point.
  if (segments.includes("..")) return [];
  const dirs: string[] = [];
  for (let i = segments.length; i >= 0; i--) {
    const sub = segments.slice(0, i).join("/");
    dirs.push(sub === "" ? base : resolve(`${base}/${sub}`));
  }
  return [...new Set(dirs)];
}

/**
 * Read-only detection of the memory limit of the cgroup this process runs
 * in, from mountinfo, cgroup membership and limit-file text sources. The
 * actual cgroup mount points are resolved from mountinfo so that private
 * cgroup namespaces and non-standard mount locations are handled. The
 * hierarchy is walked from the own cgroup up to the mount root and the
 * smallest finite limit is taken, because memory.max may be enforced by an
 * ancestor rather than the leaf cgroup. No cgroup file is written, created
 * or removed. Returns null when no finite limit can be detected.
 */
export function detectOuterMemoryLimitFrom(
  mountinfo: string | null,
  ownCgroup: string | null,
  readLimitText: (dir: string, file: CgroupLimitFile) => string | null,
): { bytes: number; source: "cgroup-v2" | "cgroup-v1" } | null {
  const mounts = mountinfo === null ? { v2: null, v1Memory: null } : parseCgroupMounts(mountinfo);
  const own = ownCgroup === null ? { v2: null, v1Memory: null } : parseOwnCgroup(ownCgroup);
  const readLimit = (dir: string, file: CgroupLimitFile): number | null => {
    if (!isSafeCgroupDir(dir)) return null;
    const raw = readLimitText(dir, file);
    return raw === null ? null : readFiniteLimitText(raw);
  };
  // cgroup v2.
  const v2Mount = mounts.v2 ?? { mountPoint: CGROUP_MOUNT, root: "/" };
  if (own.v2 !== null) {
    let best: number | null = null;
    const rel = relativeToMount(own.v2, v2Mount.root);
    for (const dir of ancestorDirs(v2Mount.mountPoint, rel)) {
      const bytes = readLimit(dir, "memory.max");
      if (bytes !== null && (best === null || bytes < best)) best = bytes;
    }
    if (best !== null) return { bytes: best, source: "cgroup-v2" };
  }
  // cgroup v1: same hierarchical walk over the memory controller.
  const v1Mount = mounts.v1Memory ?? { mountPoint: join(CGROUP_MOUNT, "memory"), root: "/" };
  const v1Dirs = own.v1Memory === null
    ? [v1Mount.mountPoint]
    : ancestorDirs(v1Mount.mountPoint, relativeToMount(own.v1Memory, v1Mount.root));
  let bestV1: number | null = null;
  for (const dir of v1Dirs) {
    const bytes = readLimit(dir, "memory.limit_in_bytes");
    if (bytes !== null && (bestV1 === null || bytes < bestV1)) bestV1 = bytes;
  }
  return bestV1 === null ? null : { bytes: bestV1, source: "cgroup-v1" };
}

/**
 * Read-only detection from the live kernel interfaces. Trust boundary: the
 * paths passed to the limit reader come from parseCgroupMounts and
 * parseOwnCgroup; isSafeCgroupDir rejects relative or traversal paths.
 */
export function detectOuterMemoryLimit(): { bytes: number; source: "cgroup-v2" | "cgroup-v1" } | null {
  let mountinfo: string | null = null;
  try {
    mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    // mountinfo unavailable: fall back to legacy locations.
  }
  let ownCgroup: string | null = null;
  try {
    ownCgroup = readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    // cgroup membership unavailable: only the v1 mount root can be checked.
  }
  return detectOuterMemoryLimitFrom(mountinfo, ownCgroup, (dir, file) => {
    if (!isSafeCgroupDir(dir)) return null;
    try {
      // nosemgrep -- validated: absolute cgroup dir without traversal, fixed limit filename.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup limit path
      return readFileSync(join(dir, file), "utf8");
    } catch {
      return null;
    }
  });
}

/**
 * Resolve the outer container memory limit for hosted-container mode.
 *
 * The kernel-detected cgroup limit and the operator declaration
 * (`EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB`) are kept distinct: the
 * value in force is the smaller of the two, and its `source` says which
 * one it came from. A declaration therefore never raises the limit above
 * what the kernel enforces and is never presented as a detected limit.
 * Returns null when neither yields a finite limit, or when a declaration is
 * malformed (startup must fail closed in both cases).
 */
export function resolveOuterMemoryLimit(
  env: NodeJS.ProcessEnv,
  detect: () => { bytes: number; source: "cgroup-v2" | "cgroup-v1" } | null = detectOuterMemoryLimit,
): OuterMemoryLimit | null {
  let declaredBytes: number | null = null;
  const declared = env.EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB;
  if (declared !== undefined && declared !== "") {
    const mib = Number(declared);
    if (!Number.isInteger(mib) || mib < 1 || mib > 65_536) return null;
    declaredBytes = mib * 1024 * 1024;
  }
  const detected = detect();
  const detectedBytes = detected === null ? null : detected.bytes;
  if (declaredBytes === null && detected === null) return null;
  if (detected === null) return { bytes: declaredBytes as number, source: "declared", detectedBytes, declaredBytes };
  if (declaredBytes !== null && declaredBytes < detected.bytes) {
    return { bytes: declaredBytes, source: "declared", detectedBytes, declaredBytes };
  }
  return { bytes: detected.bytes, source: detected.source, detectedBytes, declaredBytes };
}

/**
 * Startup rehearsal for hosted-container mode: start a hardened helper that
 * reports the restrictions it inherited, verify them, then kill its process
 * group and confirm it is gone within the bounded grace. No cgroup is used.
 * Returns false when the launcher facilities are unavailable, the inherited
 * restrictions are wrong, or teardown cannot be confirmed.
 */
export async function probeHostedIsolation(cfg: { maxFds: number; useNamespaces: boolean }): Promise<boolean> {
  const payload = `
const fs = require("node:fs");
const status = fs.readFileSync("/proc/self/status", "utf8");
const limits = fs.readFileSync("/proc/self/limits", "utf8");
const stat = fs.readFileSync("/proc/self/stat", "utf8");
const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
const envKeys = fs.readFileSync("/proc/self/environ", "utf8").split("\\0").filter(Boolean).map((e) => e.slice(0, e.indexOf("=")));
process.stdout.write(JSON.stringify({
  nnp: /^NoNewPrivs:\\s+1$/m.test(status),
  nofile: Number((/^Max open files\\s+(\\d+)\\s+(\\d+)/m.exec(limits) ?? [])[1]),
  envKeys: envKeys.sort(),
  leader: Number(fields[2]) === process.pid,
}) + "\\n");
setInterval(() => {}, 1000);
`;
  let child: ChildProcessWithoutNullStreams | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const spawned = spawnHardened(process.execPath, ["-e", payload], { maxFds: cfg.maxFds, useNamespaces: cfg.useNamespaces });
    if (!spawned) return false;
    child = spawned;
    const pid = child.pid;
    if (pid === undefined) return false;
    const report = await new Promise<Record<string, unknown> | null>((done) => {
      let output = "";
      const settle = (value: Record<string, unknown> | null): void => {
        done(value);
      };
      const onFailure = (): void => {
        settle(null);
      };
      const onData = (chunk: Buffer): void => {
        output += chunk.toString("utf8");
        const line = output.split("\n").find((l) => l.trim().startsWith("{"));
        if (!line) return;
        try {
          settle(JSON.parse(line) as Record<string, unknown>);
        } catch {
          settle(null);
        }
      };
      timer = setTimeout(onFailure, HOSTED_TEARDOWN_GRACE_MS);
      spawned.once("error", onFailure);
      spawned.stdout.once("error", onFailure);
      spawned.stdin.once("error", onFailure);
      spawned.once("close", onFailure);
      spawned.stdout.on("data", onData);
    });
    if (timer) clearTimeout(timer);
    if (!report || report.nnp !== true || report.nofile !== cfg.maxFds) return false;
    if (JSON.stringify(report.envKeys) !== JSON.stringify(["PATH"])) return false;
    if (!cfg.useNamespaces && report.leader !== true) return false;
    try { process.kill(-pid, "SIGKILL"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
    await confirmGroupGone(pid);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    if (child?.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}
