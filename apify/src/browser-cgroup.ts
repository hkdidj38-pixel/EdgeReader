/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: cgroup v2 memory containment for browser attempts (Gate 1).
 *
 * Layout (prepared by scripts/prepare-test-cgroup.sh):
 *
 *   <root>/                       process-free; subtree_control carries memory
 *   <root>/service/               the Node service process lives here
 *   <root>/att-<pid>-<seq>-<ts>/  one cgroup per browser attempt:
 *                                  memory.max = the hard boundary,
 *                                  memory.swap.max = 0, memory.oom.group = 1
 *
 * The bridge is spawned first (detached, never allowed to read its request
 * yet), stopped with SIGSTOP, moved into its attempt cgroup, verified, and
 * only then resumed and fed its request — so no browser work ever runs
 * outside the containment. Migration into a cgroup requires write access to
 * the SOURCE cgroup's cgroup.procs; on cgroup v2 that is the owner of the
 * nearest ancestor that has no internal processes, which is exactly why the
 * service must be relocated into <root>/service/ before anything else.
 *
 * All filesystem paths here are filesystem paths of a cgroup v2 mount (the
 * kernel's fs, not user files): creation, writes and rmdir are enforced by
 * cgroupfs itself, so a symlink planted under a writable root cannot redirect
 * memory.max or cgroup.procs to an arbitrary file (EIO/EPERM from the
 * non-cgroup inode), and every attempt cgroup is a direct child of the
 * prepared root — no `..` traversal can escape it.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Default hard boundary: 256 MiB (above the 192 MiB RSS fast-kill). */
export const DEFAULT_BROWSER_MEMORY_MAX_MIB = 256;
export const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup/edgereader-browser";

export interface CgroupIsolationConfig {
  /** Filesystem path of the prepared cgroup v2 root (owner must be this user). */
  root: string;
  /** memory.max for every attempt cgroup, in bytes. */
  maxMemoryBytes: number;
}

export interface AttemptCgroup {
  dir: string;
  /** Move a spawned pid into the attempt cgroup and verify it landed there. */
  contain(pid: number): boolean;
  /** True if the kernel OOM-killed something inside this cgroup. */
  oomKilled(): boolean;
  /** Kill everything inside (descendants included) and remove the cgroup. */
  destroy(): Promise<void>;
}

/** True when this host mounts cgroup v2 with the memory controller. */
export function cgroup2MemoryPresent(): boolean {
  try {
    return readFileSync("/sys/fs/cgroup/cgroup.controllers", "utf8").includes("memory");
  } catch {
    return false;
  }
}

/**
 * Prepare <root> for containment: it must exist, expose the memory
 * controller to children, and be reachable as an ancestor of this process.
 * Returns false instead of throwing — callers decide fail-closed policy.
 */
export function ensureCgroupRoot(root: string): boolean {
  if (!cgroup2MemoryPresent()) return false;
  let dir: string;
  try {
    dir = resolve(root);
    // The root must live inside the cgroup2 mount: anything else cannot
    // be a real cgroup, and resolving the symlink chain keeps the later
    // per-attempt mkdir underneath that mount.
    const mount = resolve("/sys/fs/cgroup");
    if (dir !== mount && !dir.startsWith(`${mount}/`)) return false;
    mkdirSync(dir, { recursive: true });
    const control = join(dir, "cgroup.subtree_control");
    if (!existsSync(control)) return false;
    if (!readFileSync(control, "utf8").includes("memory")) {
      // Needs write access (owner/root) and a process-free directory.
      writeFileSync(control, "+memory");
    }
    return readFileSync(control, "utf8").includes("memory");
  } catch {
    return false;
  }
}

let attemptSeq = 0;

/**
 * Create the per-attempt cgroup with its memory limits. Returns null when
 * containment cannot be established (caller must fail the attempt closed).
 */
export function createAttemptCgroup(cfg: CgroupIsolationConfig): AttemptCgroup | null {
  if (!ensureCgroupRoot(cfg.root)) return null;
  const root = resolve(cfg.root);
  const dir = join(root, `att-${process.pid}-${++attemptSeq}-${Date.now().toString(36)}`);
  try {
    mkdirSync(dir);
    writeFileSync(join(dir, "memory.max"), String(cfg.maxMemoryBytes));
    try {
      writeFileSync(join(dir, "memory.swap.max"), "0");
    } catch {
      /* swap accounting is unavailable: memory.max alone still bounds anon+cache */
    }
    try {
      writeFileSync(join(dir, "memory.oom.group"), "1");
    } catch {
      /* oom.group is best-effort; per-pid kill still covers it */
    }
  } catch {
    try {
      rmdirSync(dir);
    } catch {
      /* nothing to clean */
    }
    return null;
  }

  const readProcs = (): number[] => {
    try {
      return readFileSync(join(dir, "cgroup.procs"), "utf8")
        .split("\n")
        .map((l) => Number(l.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      return [];
    }
  };

  return {
    dir,
    contain(pid: number): boolean {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        writeFileSync(join(dir, "cgroup.procs"), String(pid));
      } catch {
        return false;
      }
      // Verify membership rather than trusting the write: a silently
      // unmigrated bridge must never look contained.
      return readProcs().includes(pid);
    },
    oomKilled(): boolean {
      try {
        const events = readFileSync(join(dir, "memory.events"), "utf8");
        const m = /oom_kill\s+(\d+)/.exec(events);
        return m !== null && Number(m[1]) > 0;
      } catch {
        return false;
      }
    },
    async destroy(): Promise<void> {
      // 1) kill the whole group from inside the cgroup (kernel-side, covers
      //    every descendant, including ones that changed process group)
      try {
        writeFileSync(join(dir, "cgroup.kill"), "1");
      } catch {
        /* older kernel: fall through to per-pid kill */
      }
      // 2) belt and braces: SIGKILL whatever still reports in
      for (const pid of readProcs()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      // 3) remove the cgroup (retries while the kernel finishes teardown)
      for (let i = 0; i < 40; i++) {
        try {
          rmdirSync(dir);
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    },
  };
}

/**
 * Full rehearsal of the containment mechanics: prepare the root, create an
 * attempt cgroup, migrate a throwaway process in, verify, tear down. The
 * hybrid entrypoints call this at startup — if it fails, supported hybrid
 * execution stays disabled instead of degrading silently.
 */
export async function probeCgroupIsolation(cfg: CgroupIsolationConfig): Promise<boolean> {
  if (!ensureCgroupRoot(cfg.root)) return false;
  const attempt = createAttemptCgroup(cfg);
  if (attempt === null) return false;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    env: { PATH: process.env.PATH ?? "" },
    stdio: ["ignore", "ignore", "ignore"],
  });
  let contained = false;
  try {
    if (child.pid !== undefined) contained = attempt.contain(child.pid);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
    await attempt.destroy();
  }
  return contained;
}

/**
 * Remove attempt cgroups left behind by a previous crash (stale att-* and
 * probe dirs): kill anything still inside, then rmdir. Called at hybrid
 * startup before the first attempt.
 */
export async function sweepStaleAttemptCgroups(root: string): Promise<number> {
  if (!ensureCgroupRoot(root)) return 0;
  const base = resolve(root);
  let swept = 0;
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!/^(att-|\.probe-)/.test(name)) continue;
    const dir = join(base, name);
    try {
      const procs = readFileSync(join(dir, "cgroup.procs"), "utf8")
        .split("\n")
        .map((l) => Number(l.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      for (const pid of procs) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      for (let i = 0; i < 40; i++) {
        try {
          rmdirSync(dir);
          swept++;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    } catch {
      /* entry vanished mid-sweep */
    }
  }
  return swept;
}

/** Resolve the parent cgroup path of this process ("0::/a/b" -> "/a/b"). */
export function currentCgroupPath(): string | null {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .find((l) => l.startsWith("0::"));
    if (!line) return null;
    return line.slice(line.indexOf(":") + 2).trim();
  } catch {
    return null;
  }
}

/** Filesystem path of the cgroup directory that contains this process. */
export function currentCgroupDir(): string | null {
  const rel = currentCgroupPath();
  if (rel === null || !rel.startsWith("/")) return null;
  const dir = resolve(`/sys/fs/cgroup${rel}`);
  return dir === "/sys/fs/cgroup" ? null : dir;
}
