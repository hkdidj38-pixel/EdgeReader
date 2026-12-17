/**
 * SPDX-License-Identifier: Elastic-2.0
 * Responsibility: Create and verify a private cgroup v2 for each browser attempt.
 * The launcher joins the cgroup before it execs the browser. Existing memory
 * charges do not migrate with a process. Never sweep another instance's groups.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync, constants, mkdirSync, readFileSync, realpathSync, rmdirSync, statfsSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const DEFAULT_BROWSER_MEMORY_MAX_MIB = 256;
export const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup/edgereader-browser";
const MOUNT = "/sys/fs/cgroup";
const INSTANCE = randomUUID();

export interface CgroupIsolationConfig {
  root: string;
  maxMemoryBytes: number;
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
const LAUNCH = `
const fs = require("node:fs");
const [dir, binary, ...args] = process.argv.slice(1);
try {
  const procs = dir + "/cgroup.procs";
  fs.writeFileSync(procs, String(process.pid));
  if (!fs.readFileSync(procs, "utf8").split("\\n").includes(String(process.pid))) process.exit(125);
  process.execve(binary, [binary, ...args], { PATH: "/usr/local/bin:/usr/bin:/bin" });
} catch {
  process.exit(125);
}
`;

export function spawnContained(
  group: AttemptCgroup,
  binary: string,
  args: string[] = [],
): ChildProcessWithoutNullStreams {
  if (!isAbsolute(binary)) throw new Error("Browser executable must be an absolute path.");
  return spawn(process.execPath, ["-e", LAUNCH, "--", group.dir, binary, ...args], {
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
    if (!readFileSync(control, "utf8").split(/\s+/).includes("memory")) writeFileSync(control, "+memory");
    return readFileSync(control, "utf8").split(/\s+/).includes("memory");
  } catch {
    return false;
  }
}

let sequence = 0;

export function createAttemptCgroup(cfg: CgroupIsolationConfig): AttemptCgroup | null {
  if (!Number.isSafeInteger(cfg.maxMemoryBytes) || cfg.maxMemoryBytes <= 0 || !ensureCgroupRoot(cfg.root)) return null;
  const dir = join(resolve(cfg.root), `att-${INSTANCE}-${++sequence}`);
  let created = false;
  try {
    mkdirSync(dir);
    created = true;
    writeFileSync(join(dir, "memory.max"), String(cfg.maxMemoryBytes));
    writeFileSync(join(dir, "memory.swap.max"), "0");
    writeFileSync(join(dir, "memory.oom.group"), "1");
    if (readFileSync(join(dir, "memory.max"), "utf8").trim() !== String(cfg.maxMemoryBytes) ||
        readFileSync(join(dir, "memory.swap.max"), "utf8").trim() !== "0" ||
        readFileSync(join(dir, "memory.oom.group"), "utf8").trim() !== "1") throw new Error("Invalid cgroup limits");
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
