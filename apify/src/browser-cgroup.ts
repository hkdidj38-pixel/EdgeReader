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
const SETPRIV_CANDIDATES = ["/usr/bin/setpriv", "/bin/setpriv"] as const;
const UNSHARE_CANDIDATES = ["/usr/bin/unshare", "/bin/unshare"] as const;
const PRLIMIT_CANDIDATES = ["/usr/bin/prlimit", "/bin/prlimit"] as const;
const REQUIRED_ZERO_CAP_FIELDS = ["CapInh", "CapPrm", "CapEff", "CapAmb", "CapBnd"] as const;

/** Only canonical absolute cgroup paths without traversal segments are used. */
function isSafeCgroupDir(dir: string): boolean {
  return isAbsolute(dir) && !dir.includes("\0") && !dir.split("/").includes("..");
}

/** Join a fixed control filename onto a validated attempt cgroup directory. */
function cgroupControl(dir: string, file: string): string {
  if (!isSafeCgroupDir(dir)) throw new Error("Invalid cgroup directory.");
  return join(dir, file);
}

/** When set to "1", the launcher clears capabilities via
 * `setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all` before
 * execve when any capability set is non-zero. Requires CAP_SETPCAP if the
 * bounding set is not already empty. */
const ENFORCE_CAPS_ENV = "EDGEREADER_BROWSER_ENFORCE_CAPS";

/** True when capability enforcement is required at the launcher boundary. */
function enforceCaps(): boolean {
  return process.env[ENFORCE_CAPS_ENV] === "1";
}

/** Trust boundary: launcher candidates are fixed absolute literals, never env or input. */
function resolveTrustedBinary(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || candidate.includes("..")) continue;
    try {
      // nosemgrep -- validated: candidate is one of the fixed absolute launcher literals.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated fixed launcher path
      accessSync(candidate, constants.X_OK);
      // Reject busybox symlinks (e.g. default Alpine setpriv/unshare applets)
      // because they omit util-linux flags such as --bounding-set=-all.
      // nosemgrep -- validated: candidate is one of the fixed absolute launcher literals.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated fixed launcher path
      if (realpathSync(candidate) === "/bin/busybox") continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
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
// Privilege hardening (NNP, RLIMIT_NOFILE, optional capability drop) is
// applied by the prlimit + setpriv wrapper chain outside this script; this
// script only handles cgroup joining and execve.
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

/** Check whether util-linux setpriv is available for privilege dropping before execve. */
export function setprivAvailable(): boolean {
  return resolveTrustedBinary(SETPRIV_CANDIDATES) !== null;
}

/** Check whether util-linux prlimit is available for RLIMIT_NOFILE enforcement. */
export function prlimitAvailable(): boolean {
  return resolveTrustedBinary(PRLIMIT_CANDIDATES) !== null;
}

/** Check whether util-linux unshare is available for namespace isolation. */
export function unshareAvailable(): boolean {
  return resolveTrustedBinary(UNSHARE_CANDIDATES) !== null;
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

/** Parse a hexadecimal Linux capability bitmask from /proc/<pid>/status. */
export function parseHexCapMask(raw: string | null): bigint | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^[0-9a-fA-F]+$/.test(trimmed)) return null;
  return BigInt(`0x${trimmed}`);
}

/** Return true iff a capability mask parses as valid hex and equals zero. */
export function isCapMaskZero(raw: string | null): boolean {
  const mask = parseHexCapMask(raw);
  return mask !== null && mask === 0n;
}

/** Verify no_new_privileges is set (value "1" in /proc/self/status). */
export function isNoNewPrivsSet(): boolean {
  return procStatusField("NoNewPrivs") === "1";
}

/** Verify the capability bounding set is empty (0x0000000000000000). */
export function isCapBoundingSetEmpty(): boolean {
  return isCapMaskZero(procStatusField("CapBnd"));
}

/** Verify all five Linux capability sets (Inh/Prm/Eff/Amb/Bnd) are empty. */
export function areAllCapSetsEmpty(): boolean {
  return REQUIRED_ZERO_CAP_FIELDS.every((field) => isCapMaskZero(procStatusField(field)));
}

function buildHardenedSpawn(
  targetBinary: string,
  targetArgs: string[],
  opts: { maxFds?: number; cwd?: string; useNamespaces?: boolean },
): ChildProcessWithoutNullStreams | null {
  const setpriv = resolveTrustedBinary(SETPRIV_CANDIDATES);
  const prlimit = resolveTrustedBinary(PRLIMIT_CANDIDATES);
  if (!setpriv || !prlimit) return null;
  const unshare = opts.useNamespaces ? resolveTrustedBinary(UNSHARE_CANDIDATES) : null;
  if (opts.useNamespaces && !unshare) return null;
  const maxFds = opts.maxFds ?? DEFAULT_MAX_FDS;
  if (!Number.isSafeInteger(maxFds) || maxFds <= 0) return null;

  // Command chain: prlimit --nofile=<max>:<max> [unshare --pid --fork --]
  //   setpriv [--bounding-set=-all --inh-caps=-all --ambient-caps=-all] --nnp -- <target> <args...>
  // Skip --bounding-set=-all only when all capability sets are already zero
  // (for example, inside a --cap-drop=ALL container or pre-dropped runner):
  // Linux rejects PR_CAPBSET_DROP with EPERM when CAP_SETPCAP is absent even
  // if every bit is already 0.
  const setprivArgs: string[] = [];
  if (enforceCaps() && !areAllCapSetsEmpty()) {
    setprivArgs.push("--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all");
  }
  setprivArgs.push("--nnp", "--", targetBinary, ...targetArgs);
  const prlimitArgs = unshare
    ? [`--nofile=${maxFds}:${maxFds}`, unshare, "--pid", "--fork", "--", setpriv, ...setprivArgs]
    : [`--nofile=${maxFds}:${maxFds}`, setpriv, ...setprivArgs];
  return spawn(prlimit, prlimitArgs, {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    cwd: opts.cwd,
    stdio: "pipe",
    detached: true,
    shell: false,
  });
}

/**
 * Spawn a process with no-new-privileges and RLIMIT_NOFILE hardening.
 * When `opts.dir` is set, runs the cgroup launcher via Node to join the cgroup
 * before execve'ing `binary`. Otherwise executes `binary` directly so native
 * executables (such as the Rust bridge ELF) are never passed to Node.
 * Returns null if required launcher binaries are unavailable (fail closed).
 */
export function spawnHardened(
  binary: string,
  args: string[] = [],
  opts: { maxFds?: number; cwd?: string; dir?: string; useNamespaces?: boolean } = {},
): ChildProcessWithoutNullStreams | null {
  if (!isAbsolute(binary)) throw new Error("Browser executable must be an absolute path.");
  if (opts.dir) {
    return buildHardenedSpawn(
      process.execPath,
      ["-e", makeLaunch(), "--", opts.dir, binary, ...args],
      opts,
    );
  }
  return buildHardenedSpawn(binary, args, opts);
}

export function spawnContained(
  group: AttemptCgroup,
  binary: string,
  args: string[] = [],
  opts: { maxFds?: number; useNamespaces?: boolean } = {},
): ChildProcessWithoutNullStreams | null {
  if (!isAbsolute(binary)) throw new Error("Browser executable must be an absolute path.");
  if (!isAbsolute(group.dir)) return null;
  try {
    accessSync(join(group.dir, "cgroup.procs"), constants.W_OK);
  } catch {
    return null;
  }
  return buildHardenedSpawn(
    process.execPath,
    ["-e", makeLaunch(), "--", group.dir, binary, ...args],
    opts,
  );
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
    if (!isSafeCgroupDir(dir) || !cgroup2MemoryPresent() || !dir.startsWith(`${MOUNT}/`) ||
        realpathSync(dir) !== dir || statfsSync(dir).type !== 0x63677270) return false;
    // Trust boundary: dir is a canonical, real path inside the cgroup v2 mount.
    const control = cgroupControl(dir, "cgroup.subtree_control");
    // nosemgrep -- validated: canonical cgroup dir inside the v2 mount, fixed control name.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    let controllers = readFileSync(control, "utf8").split(/\s+/);
    // nosemgrep -- validated: canonical cgroup dir inside the v2 mount, fixed control name.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    if (!controllers.includes("memory")) writeFileSync(control, "+memory");
    // nosemgrep -- validated: canonical cgroup dir inside the v2 mount, fixed control name.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    if (!controllers.includes("pids")) writeFileSync(control, "+pids");
    // nosemgrep -- validated: canonical cgroup dir inside the v2 mount, fixed control name.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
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
  // Trust boundary: root is validated by ensureCgroupRoot; the child name is a
  // locally generated UUID plus sequence number. Fixed control filenames only.
  const dir = join(resolve(cfg.root), `att-${INSTANCE}-${++sequence}`);
  if (!isSafeCgroupDir(dir)) return null;
  let created = false;
  try {
    mkdirSync(dir);
    created = true;
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    writeFileSync(cgroupControl(dir, "memory.max"), String(cfg.maxMemoryBytes));
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    writeFileSync(cgroupControl(dir, "memory.swap.max"), "0");
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    writeFileSync(cgroupControl(dir, "memory.oom.group"), "1");
    const maxPids = cfg.maxPids;
    if (maxPids !== undefined && Number.isInteger(maxPids) && maxPids > 0) {
      // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
      writeFileSync(cgroupControl(dir, "pids.max"), String(maxPids));
    }
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    if (readFileSync(cgroupControl(dir, "memory.max"), "utf8").trim() !== String(cfg.maxMemoryBytes) ||
        // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
        readFileSync(cgroupControl(dir, "memory.swap.max"), "utf8").trim() !== "0" ||
        // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
        readFileSync(cgroupControl(dir, "memory.oom.group"), "utf8").trim() !== "1") throw new Error("Invalid cgroup limits");
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    if (maxPids !== undefined && Number.isInteger(maxPids) && maxPids > 0 &&
        // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
        readFileSync(cgroupControl(dir, "pids.max"), "utf8").trim() !== String(maxPids)) throw new Error("Invalid pids.max");
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    accessSync(cgroupControl(dir, "cgroup.kill"), constants.W_OK);
    // nosemgrep -- validated: owned attempt cgroup dir, fixed control filename.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated cgroup control path
    readFileSync(cgroupControl(dir, "cgroup.events"), "utf8");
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
  let alreadyClosed = false;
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
      spawned.once("close", () => { alreadyClosed = true; done(false); });
    });
    if (spawned.exitCode !== null || spawned.signalCode !== null) {
      alreadyClosed = true;
    }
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
      if (!alreadyClosed) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { reject(new Error("Probe did not close.")); }, 2_000);
          });
          await Promise.race([closed, deadline]);
        } finally {
          if (timer) clearTimeout(timer);
        }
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
