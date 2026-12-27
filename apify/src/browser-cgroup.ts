/**
 * SPDX-License-Identifier: Elastic-2.0
 * Responsibility: Create and verify a private cgroup v2 for each browser attempt,
 * and harden the browser subprocess before execve (no-new-privileges, capability
 * bounding-set reduction, file-descriptor limits, PID limits). The launcher joins
 * the cgroup before it execs the browser. Existing memory charges do not migrate
 * with a process. Never sweep another instance's groups.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync, constants, mkdirSync, readFileSync, realpathSync, rmdirSync, statfsSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const DEFAULT_BROWSER_MEMORY_MAX_MIB = 256;
export const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup/edgereader-browser";
export const DEFAULT_MAX_PIDS = 64;
export const DEFAULT_MAX_FDS = 256;
const MOUNT = "/sys/fs/cgroup";
const INSTANCE = randomUUID();
const SETPRIV = "/usr/bin/setpriv";
const UNSHARE = "/usr/bin/unshare";
const PRLIMIT = "/usr/bin/prlimit";

/** When set to "1", the launcher clears the capability bounding set via
 * `setpriv --bounding-set none` before execve. Requires CAP_SETPCAP.
 * Defaults to off for local development; CI must set this to enforce
 * capability restrictions at the launcher boundary. */
const ENFORCE_CAPS_ENV = "EDGEREADER_BROWSER_ENFORCE_CAPS";

/** True when capability bounding-set enforcement is required at the
 * launcher boundary. When false (default), only NNP and RLIMIT_NOFILE are
 * applied; the Rust bridge still verifies CapBnd == 0 at startup. */
function enforceCaps(): boolean {
  return process.env[ENFORCE_CAPS_ENV] === "1";
}

export interface CgroupIsolationConfig {
  root: string;
  maxMemoryBytes: number;
  /** cgroup v2 PidsMax: bound process creation inside the attempt cgroup. */
  maxPids?: number;
  /** RLIMIT_NOFILE: bound open file descriptors for the browser process. */
  maxFds?: number;
}

export interface AttemptCgroup {
  readonly dir: string;
  contains(pid: number): boolean;
  requestKill(): void;
  oomKilled(): boolean;
  /** Resolves only after the kernel removes the empty cgroup. */
  destroy(): Promise<void>;
}

// This fixed launcher moves itself into the group before execve replaces it
// with the browser. Paths and arguments are passed as data, never shell code.
// Privilege hardening (NNP, RLIMIT_NOFILE) is applied by the prlimit + setpriv
// wrapper chain outside this script; this script only handles cgroup joining
// and execve. Capability bounding-set reduction is performed at the launcher
// boundary (setpriv --bounding-set none) when EDGEREADER_BROWSER_ENFORCE_CAPS=1;
// the Rust bridge verifies the bounding set is empty at startup.
function makeLaunch(): string {
  return `
const fs = require("node:fs");
const [dir, binary, ...args] = process.argv.slice(1);
const procs = dir + "/cgroup.procs";
fs.writeFileSync(procs, String(process.pid));
if (!fs.readFileSync(procs, "utf8").split("\\n").includes(String(process.pid))) process.exit(125);
process.execve(binary, [binary, ...args], { PATH: "/usr/local/bin:/usr/bin:/bin" });
`;
}

/** Check whether setpriv is available for privilege dropping before execve. */
export function setprivAvailable(): boolean {
  try {
    accessSync(SETPRIV, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Check whether prlimit is available for RLIMIT_NOFILE enforcement. */
export function prlimitAvailable(): boolean {
  try {
    accessSync(PRLIMIT, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Check whether unshare is available for namespace isolation. */
export function unshareAvailable(): boolean {
  try {
    accessSync(UNSHARE, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Read a /proc/self/status field value. */
export function procStatusField(name: string): string | null {
  try {
    const content = readFileSync("/proc/self/status", "utf8");
    const line = content.split("\n").find((l) => l.startsWith(`${name}:`));
    return line ? (line.split(":")[1]?.trim() ?? null) : null;
  } catch {
    return null;
  }
}

/** Verify no_new_privileges is set (value "1" in /proc/self/status). */
export function isNoNewPrivsSet(): boolean {
  return procStatusField("NoNewPrivs") === "1";
}

/** Verify the capability bounding set is empty (no capabilities retained). */
export function isCapBoundingSetEmpty(): boolean {
  const capBset = procStatusField("CapBnd");
  return capBset === "0";
}

/**
 * Spawn a process with no-new-privileges hardening: the prlimit + setpriv
 * wrapper chain applies RLIMIT_NOFILE and NNP before node runs the launcher
 * script. When EDGEREADER_BROWSER_ENFORCE_CAPS=1, also clears the capability
 * bounding set via setpriv --bounding-set none. Capability bounding-set
 * reduction is performed at the launcher boundary before execve; the Rust
 * bridge verifies the bounding set is empty at startup. Returns null if
 * setpriv or prlimit is unavailable (fail closed).
 */
export function spawnHardened(
  binary: string,
  args: string[] = [],
  opts: { maxFds?: number; cwd?: string; dir?: string; useNamespaces?: boolean } = {},
): ChildProcessWithoutNullStreams | null {
  if (!isAbsolute(binary)) throw new Error("Browser executable must be an absolute path.");
  if (!setprivAvailable()) return null;
  if (!prlimitAvailable()) return null;
  if (opts.useNamespaces && !unshareAvailable()) return null;
  const maxFds = opts.maxFds ?? DEFAULT_MAX_FDS;
  const innerArgs: string[] = [];
  if (opts.cwd) innerArgs.push("--cwd", opts.cwd);
  if (opts.dir) {
    // cgroup mode: launcher joins cgroup before execve
    innerArgs.push("-e", makeLaunch(), "--", opts.dir, binary, ...args);
  } else {
    // test-process-group mode: spawn binary directly with NNP
    innerArgs.push(binary, ...args);
  }
  // Command chain: prlimit --nofile=<max>:<max> [unshare --pid --fork --]
  //   setpriv [--bounding-set none] --nnp -- node <launcher-or-binary>
  // No "--" shell separator: spawn() executes directly, not through a shell.
  // --bounding-set none clears all Linux capabilities from the bounding set
  // before execve; requires CAP_SETPCAP and EDGEREADER_BROWSER_ENFORCE_CAPS=1.
  // Fails closed if setpriv cannot clear the bounding set when enforcement is
  // required.
  const setprivArgs: string[] = [];
  if (enforceCaps()) {
    setprivArgs.push("--bounding-set", "none");
  }
  setprivArgs.push("--nnp", "--", process.execPath, ...innerArgs);
  const prlimitArgs = opts.useNamespaces
    ? [`--nofile=${maxFds}:${maxFds}`, UNSHARE, "--pid", "--fork", "--", SETPRIV, ...setprivArgs]
    : [`--nofile=${maxFds}:${maxFds}`, SETPRIV, ...setprivArgs];
  return spawn(PRLIMIT, prlimitArgs, {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    stdio: "pipe",
    detached: true,
    shell: false,
  });
}

export function spawnContained(
  group: AttemptCgroup,
  binary: string,
  args: string[] = [],
  opts: { maxFds?: number; useNamespaces?: boolean } = {},
): ChildProcessWithoutNullStreams | null {
  if (!isAbsolute(binary)) throw new Error("Browser executable must be an absolute path.");
  if (!setprivAvailable()) return null;
  if (!prlimitAvailable()) return null;
  if (opts.useNamespaces && !unshareAvailable()) return null;
  const maxFds = opts.maxFds ?? DEFAULT_MAX_FDS;
  const innerArgs: string[] = [
    "-e", makeLaunch(), "--", group.dir, binary, ...args,
  ];
  // Command chain: prlimit --nofile=<max>:<max> [unshare --pid --fork --]
  //   setpriv [--bounding-set none] --nnp -- node <launcher-or-binary>
  // No "--" shell separator: spawn() executes directly, not through a shell.
  // --bounding-set none clears all Linux capabilities from the bounding set
  // before execve; requires CAP_SETPCAP and EDGEREADER_BROWSER_ENFORCE_CAPS=1.
  // Fails closed if setpriv cannot clear the bounding set when enforcement is
  // required.
  const setprivArgs: string[] = [];
  if (enforceCaps()) {
    setprivArgs.push("--bounding-set", "none");
  }
  setprivArgs.push("--nnp", "--", process.execPath, ...innerArgs);
  const prlimitArgs = opts.useNamespaces
    ? [`--nofile=${maxFds}:${maxFds}`, UNSHARE, "--pid", "--fork", "--", SETPRIV, ...setprivArgs]
    : [`--nofile=${maxFds}:${maxFds}`, SETPRIV, ...setprivArgs];
  return spawn(PRLIMIT, prlimitArgs, {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    stdio: "pipe",
    detached: true,
    shell: false,
  });
}

export function cgroup2MemoryPresent(): boolean {
  try {
    return statfsSync(MOUNT).type === 0x63677270 &&
      readFileSync("/sys/fs/cgroup/cgroup.controllers", "utf8").split(/\s+/).includes("memory");
  } catch {
    return false;
  }
}

/** The operator must prepare and delegate this existing directory. */
export function ensureCgroupRoot(root: string): boolean {
  try {
    const dir = resolve(root);
    if (!cgroup2MemoryPresent() || !dir.startsWith(`${MOUNT}/`) ||
        realpathSync(dir) !== dir || statfsSync(dir).type !== 0x63677270) return false;
    const control = join(dir, "cgroup.subtree_control");
    let controllers = readFileSync(control, "utf8").split(/\s+/);
    if (!controllers.includes("memory")) writeFileSync(control, "+memory");
    if (!controllers.includes("pids")) writeFileSync(control, "+pids");
    controllers = readFileSync(control, "utf8").split(/\s+/);
    return controllers.includes("memory") && controllers.includes("pids");
  } catch {
    return false;
  }
}

let sequence = 0;

export function createAttemptCgroup(cfg: CgroupIsolationConfig): AttemptCgroup | null {
  if (!Number.isSafeInteger(cfg.maxMemoryBytes) || cfg.maxMemoryBytes <= 0 || !ensureCgroupRoot(cfg.root)) return null;
  if (cfg.maxPids !== undefined && (!Number.isSafeInteger(cfg.maxPids) || cfg.maxPids <= 0)) return null;
  const dir = join(resolve(cfg.root), `att-${INSTANCE}-${++sequence}`);
  let created = false;
  try {
    mkdirSync(dir);
    created = true;
    writeFileSync(join(dir, "memory.max"), String(cfg.maxMemoryBytes));
    writeFileSync(join(dir, "memory.swap.max"), "0");
    writeFileSync(join(dir, "memory.oom.group"), "1");
    const maxPids = cfg.maxPids;
    if (maxPids !== undefined && Number.isInteger(maxPids) && maxPids > 0) {
      writeFileSync(join(dir, "pids.max"), String(maxPids));
    }
    if (readFileSync(join(dir, "memory.max"), "utf8").trim() !== String(cfg.maxMemoryBytes) ||
        readFileSync(join(dir, "memory.swap.max"), "utf8").trim() !== "0" ||
        readFileSync(join(dir, "memory.oom.group"), "utf8").trim() !== "1") throw new Error("Invalid cgroup limits");
    if (maxPids !== undefined && Number.isInteger(maxPids) && maxPids > 0 &&
        readFileSync(join(dir, "pids.max"), "utf8").trim() !== String(maxPids)) throw new Error("Invalid pids.max");
    accessSync(join(dir, "cgroup.kill"), constants.W_OK);
    readFileSync(join(dir, "cgroup.events"), "utf8");
  } catch {
    if (created) {
      try {
        rmdirSync(dir);
      } catch {
        throw new Error("Could not remove an unconfigured browser cgroup.");
      }
    }
    return null;
  }

  return {
    dir,
    contains(pid): boolean {
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try {
        return readFileSync(join(dir, "cgroup.procs"), "utf8").split("\n").includes(String(pid));
      } catch {
        return false;
      }
    },
    requestKill(): void {
      writeFileSync(join(dir, "cgroup.kill"), "1");
    },
    oomKilled(): boolean {
      const events = readFileSync(join(dir, "memory.events"), "utf8");
      return /^oom_kill [1-9][0-9]*$/m.test(events);
    },
    async destroy(): Promise<void> {
      this.requestKill();
      const until = Date.now() + 2_000;
      do {
        const events = readFileSync(join(dir, "cgroup.events"), "utf8");
        if (/^populated 0$/m.test(events)) {
          rmdirSync(dir);
          return;
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      } while (Date.now() < until);
      throw new Error("Browser cgroup remains populated.");
    },
  };
}

/** Verify a fresh executable starts inside the configured cgroup. */
export async function probeCgroupIsolation(cfg: CgroupIsolationConfig): Promise<boolean> {
  let group: AttemptCgroup | null;
  try {
    group = createAttemptCgroup(cfg);
  } catch {
    return false;
  }
  if (!group) return false;
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<void> = Promise.resolve();
  let contained = false;
  try {
    const spawned = spawnContained(group, process.execPath, ["-e", "process.stdout.write('ready'); setInterval(()=>{},1000)"]);
    if (!spawned) return false;
    child = spawned;
    closed = new Promise((done) => {
      spawned.once("close", () => { done(); });
    });
    const ready = new Promise<boolean>((done) => {
      spawned.once("error", () => { done(false); });
      spawned.stdin.once("error", () => { done(false); });
      spawned.stdout.once("error", () => { done(false); });
      spawned.stderr.once("error", () => { done(false); });
      spawned.stdout.once("data", () => { done(true); });
      spawned.once("close", () => { done(false); });
    });
    spawned.stderr.resume();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<boolean>((done) => {
        timer = setTimeout(() => { done(false); }, 2_000);
      });
      const started = await Promise.race([ready, timeout]);
      contained = started && spawned.pid !== undefined && group.contains(spawned.pid);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    contained = false;
  } finally {
    try {
      await group.destroy();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(new Error("Probe did not close.")); }, 2_000);
        });
        await Promise.race([closed, deadline]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      contained = false;
      child?.kill("SIGKILL");
    }
  }
  return contained;
}

/** Resolve the current cgroup path, for delegation diagnostics. */
export function currentCgroupPath(): string | null {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"));
    return line ? line.slice(3).trim() : null;
  } catch {
    return null;
  }
}

export function currentCgroupDir(): string | null {
  const rel = currentCgroupPath();
  if (!rel?.startsWith("/")) return null;
  const dir = resolve(`${MOUNT}${rel}`);
  return dir === MOUNT ? null : dir;
}
