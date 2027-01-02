/**
 * Production Rust bridge startup under the experimental hosted-container
 * profile. Starts the real `edgereader-browser` binary through the hardened
 * launcher (no cgroup), holds it in a navigation against a stalled loopback
 * socket, and verifies from /proc that the running bridge has all five
 * capability masks empty, NoNewPrivs=1 and RLIMIT_NOFILE applied. Skipped
 * when the bridge binary is absent or the parent still holds capabilities
 * (the bridge fails closed in that case); EDGEREADER_REQUIRE_HOSTED_PROBE=1
 * forbids skipping a missing binary.
 */
import { createServer, type Socket } from "node:net";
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
  it("starts with all five capability masks empty, NNP=1 and RLIMIT_NOFILE from the hosted config", async () => {
    // A loopback listener that accepts and never answers keeps the bridge in
    // navigation so its inherited restrictions can be inspected while alive.
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    expect(port).toBeGreaterThan(0);

    const child = spawnHardened(BRIDGE, [], { maxFds: 256, useNamespaces: false });
    if (!child) throw new Error("spawnHardened returned null");
    let report = "";
    try {
      child.stderr.resume();
      const pid = child.pid;
      if (pid === undefined) throw new Error("bridge has no pid");
      child.stdin.end(`${JSON.stringify({
        version: 1,
        url: `http://127.0.0.1:${port}/`,
        timeoutMs: 6_000,
        maxResponseBytes: 1048576,
        maxSerializedBytes: 1048576,
        maxDomNodes: 20_000,
        maxDepth: 512,
        allowedHosts: ["127.0.0.1"],
        enforcePinned: true,
      })}\n`);
      const deadline = Date.now() + 4_000;
      let exeVerified = false;
      // Identify the production Rust bridge through /proc/<pid>/exe before
      // sampling any inherited restriction. Stop it once identified so the
      // sample cannot race its navigation exit.
      for (;;) {
        if (!/^[1-9][0-9]*$/.test(String(pid))) throw new Error("invalid pid");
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
      report = `${status}\n${limits}`;
      const nofile = /^Max open files\s+(\d+)\s+(\d+)/m.exec(report);
      expect(nofile?.slice(1)).toEqual(["256", "256"]);
      expect(statusField(report, "NoNewPrivs")).toBe("1");
      for (const field of ["CapInh", "CapPrm", "CapEff", "CapAmb", "CapBnd"]) {
        expect(statusField(report, field), field).toBe("0000000000000000");
      }
    } finally {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
      expect(await waitForProcessGone(child.pid as number)).toBe(true);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
