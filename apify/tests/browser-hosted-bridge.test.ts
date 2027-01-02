/**
 * Production Rust bridge startup under the experimental hosted-container
 * profile. Starts the real `edgereader-browser` binary through the hardened
 * launcher (no cgroup) and keeps it blocked waiting for its request on stdin.
 * Before sampling any restriction, /proc/<pid>/exe must identify the built
 * bridge file (device/inode and link target). Then /proc/<pid>/status and
 * /proc/<pid>/limits must show all five capability masks empty, NoNewPrivs=1
 * and RLIMIT_NOFILE from the hosted config. Skipped when the bridge binary is
 * absent or the parent still holds capabilities (the bridge fails closed in
 * that case); EDGEREADER_REQUIRE_HOSTED_PROBE=1 forbids skipping.
 */
import { existsSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnHardened } from "../src/browser-cgroup";

const BRIDGE = process.env.EDGEREADER_BROWSER_BINARY ?? "";
const PRESENT = BRIDGE !== "" && isAbsolute(BRIDGE) && existsSync(BRIDGE);
if (process.env.EDGEREADER_REQUIRE_HOSTED_PROBE === "1" && !PRESENT) {
  throw new Error("required hosted-bridge lane has no built production bridge binary");
}

function statusField(text: string, name: string): string | null {
  const line = text.split("\n").find((l) => l.startsWith(`${name}:`));
  return line ? (line.split(":")[1]?.trim() ?? null) : null;
}

const PARENT_CAP_BND = statusField(readFileSync("/proc/self/status", "utf8"), "CapBnd");
const CAPS_DROPPED = PARENT_CAP_BND === "0000000000000000";
if (process.env.EDGEREADER_REQUIRE_HOSTED_PROBE === "1" && !CAPS_DROPPED) {
  throw new Error("required hosted-bridge lane must run on a cap-dropped runner");
}

/** True when /proc/<pid>/exe is the production bridge file. Trust boundary: numeric pid only. */
function procExeIsProductionBridge(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  const exePath = `/proc/${pid}/exe`;
  try {
    const exeStat = statSync(exePath);
    const bridgeStat = statSync(BRIDGE);
    if (exeStat.dev !== bridgeStat.dev || exeStat.ino !== bridgeStat.ino) return false;
    const link = readlinkSync(exePath).replace(/ \(deleted\)$/, "");
    return link === BRIDGE || link === realpathSync(BRIDGE);
  } catch {
    return false;
  }
}

async function waitForProcessGone(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) return true;
    } catch {
      return true;
    }
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe.skipIf(!PRESENT || !CAPS_DROPPED)("production bridge: hosted-container startup", () => {
  it("identifies the production bridge through /proc/PID/exe, then requires five empty capability masks, NNP=1 and RLIMIT_NOFILE", async () => {
    const child = spawnHardened(BRIDGE, [], { maxFds: 256, useNamespaces: false });
    if (!child) throw new Error("spawnHardened returned null");
    try {
      child.stderr.resume();
      const pid = child.pid;
      if (pid === undefined) throw new Error("bridge has no pid");
      if (!/^[1-9][0-9]*$/.test(String(pid))) throw new Error("invalid pid");
      // Do not write a request: the bridge blocks reading stdin, so it stays
      // alive while its identity and inherited restrictions are sampled.
      const deadline = Date.now() + 4_000;
      let exeVerified = false;
      for (;;) {
        if (procExeIsProductionBridge(pid)) {
          exeVerified = true;
          process.kill(pid, "SIGSTOP");
          break;
        }
        if (child.exitCode !== null) {
          throw new Error(`bridge exited before /proc/${pid}/exe matched the production binary (code ${child.exitCode})`);
        }
        if (Date.now() > deadline) throw new Error("production bridge exe was not identified in time");
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(exeVerified).toBe(true);
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const limits = readFileSync(`/proc/${pid}/limits`, "utf8");
      const nofile = /^Max open files\s+(\d+)\s+(\d+)/m.exec(limits);
      expect(nofile?.slice(1)).toEqual(["256", "256"]);
      expect(statusField(status, "NoNewPrivs")).toBe("1");
      for (const field of ["CapInh", "CapPrm", "CapEff", "CapAmb", "CapBnd"]) {
        expect(statusField(status, field), field).toBe("0000000000000000");
      }
    } finally {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
      expect(await waitForProcessGone(child.pid as number)).toBe(true);
    }
  });
});
