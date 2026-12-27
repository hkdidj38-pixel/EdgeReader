/**
 * Gate 1 — cgroup v2 memory containment for browser attempts:
 * memory.max enforcement with the Node service surviving browser OOM,
 * process/descendant cleanup on every termination path (success, timeout,
 * cancellation, crash), startup probe rehearsal, instance isolation, and
 * fail-closed behavior when containment cannot be established.
 *
 * Skipped ONLY when this host has no cgroup v2 + memory controller
 * (reported as skipped, never as passed). When cgroup v2 IS present but
 * preparation fails, these tests fail loudly — no silent downgrade.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attemptBrowserRender, type BrowserGateConfig } from "../src/browser-adapter";
import { createAttemptCgroup, currentCgroupPath, probeCgroupIsolation } from "../src/browser-cgroup";
import { cgroup2Ready, ensureTestCgroup } from "./helpers/cgroup";

const MIB = 1024 * 1024;
const PRESENT = cgroup2Ready();

describe.skipIf(!PRESENT)("Gate 1: cgroup v2 memory containment", () => {
  let root = "";
  let dir = "";
  const LIMITS = {
    timeoutMs: 8_000,
    maxResponseBytes: 4 * MIB,
    maxSerializedBytes: 4 * MIB,
    robotsSnapshot: { v: 1 as const, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }] },
  };

  beforeAll(() => {
    // Throws when cgroup v2 exists but delegation cannot be prepared:
    // enforcement unavailable = loud failure, never a silent skip.
    root = ensureTestCgroup("cgroup");
    dir = mkdtempSync(join(tmpdir(), "edgereader-cgroup-"));
  });

  afterAll(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  function fakeBinary(name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!${process.execPath}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  const cgroupGate = (binaryPath: string, maxMib = 128): BrowserGateConfig => ({
    binaryPath,
    allowedHosts: ["127.0.0.1"],
    isolation: { mode: "cgroup", root, maxMemoryBytes: maxMib * MIB, maxPids: 64, maxFds: 256, useNamespaces: false },
  });

  function attemptDirs(): string[] {
    try {
      return readdirSync(root).filter((n) => n.startsWith("att-"));
    } catch {
      return [];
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

  async function waitForFile(path: string, timeoutMs = 4_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (existsSync(path)) return readFileSync(path, "utf8");
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${path}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("the test runner itself lives in the prepared service cgroup", () => {
    const cg = currentCgroupPath();
    expect(cg).not.toBeNull();
    expect(cg?.endsWith("/service")).toBe(true);
    expect(cg).toContain("edgereader-tests");
  });

  it("a successful attempt runs contained and leaves no attempt cgroup behind", async () => {
    const bin = fakeBinary(
      "ok.cjs",
      `let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
        console.log(JSON.stringify({version:1,status:"ok",finalUrl:"http://127.0.0.1/",html:"<html>ok</html>",elements:0}));
      });`,
    );
    const out = await attemptBrowserRender("http://127.0.0.1/x", cgroupGate(bin), LIMITS);
    expect(out.ok).toBe(true);
    expect(attemptDirs()).toEqual([]);
  });

  it("memory.max is enforced: the bridge is OOM-killed, the Node service survives", async () => {
    const hog = fakeBinary(
      "hog.cjs",
      `let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
        const held=[];
        setInterval(()=>{
          const b = Buffer.alloc(16*1024*1024);
          b.fill(7); // touch every page: demand-zero pages are not cgroup-charged
          held.push(b);
        }, 5);
      });`,
    );
    const out = await attemptBrowserRender("http://127.0.0.1/x", cgroupGate(hog, 128), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
    expect(attemptDirs()).toEqual([]);
    // The service survived the browser OOM and keeps serving attempts.
    const after = await attemptBrowserRender(
      "http://127.0.0.1/x",
      cgroupGate(
        fakeBinary(
          "ok-after.cjs",
          `let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
            console.log(JSON.stringify({version:1,status:"ok",finalUrl:"http://127.0.0.1/",html:"<html>ok</html>",elements:0}));
          });`,
        ),
      ),
      LIMITS,
    );
    expect(after.ok).toBe(true);
  });

  it("descendants spawned by the bridge are contained in the attempt cgroup and die with it", async () => {
    const gpidFile = join(dir, "contained-gpid.txt");
    const bin = fakeBinary(
      "child-runner.cjs",
      `const { spawn } = require("node:child_process");
       const fs = require("node:fs");
       let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
         // spawned only after the adapter wrote stdin — i.e. after the
         // bridge started inside its attempt cgroup
         const g = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
         g.unref(); // bridge must exit after responding; adapter kills the group
         // record pid + live cgroup membership now: the adapter tears the
         // attempt down BEFORE its promise resolves, so the test cannot
         // inspect /proc afterwards.
         const membership = fs.readFileSync("/proc/" + g.pid + "/cgroup", "utf8");
         fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid) + "\\n" + membership);
         setTimeout(()=>console.log(JSON.stringify({version:1,status:"ok",finalUrl:"http://127.0.0.1/",html:"<html>ok</html>",elements:0})), 400);
       });`,
    );
    const out = await attemptBrowserRender("http://127.0.0.1/x", cgroupGate(bin), LIMITS);
    expect(out.ok).toBe(true);
    const record = await waitForFile(gpidFile);
    const [pidLine, ...membershipLines] = record.split("\n");
    const gpid = Number(pidLine);
    expect(Number.isInteger(gpid) && gpid > 0).toBe(true);
    // Containment proof: while alive, the descendant's cgroup was the att dir.
    expect(membershipLines.join("\n")).toContain(`${root.slice("/sys/fs/cgroup".length)}/att-`);
    // …and it dies with the attempt.
    expect(await waitForProcessGone(gpid)).toBe(true);
    expect(attemptDirs()).toEqual([]);
  });

  it("timeout kills descendants and removes the attempt cgroup", async () => {
    const gpidFile = join(dir, "timeout-gpid.txt");
    const bin = fakeBinary(
      "hang-child.cjs",
      `const { spawn } = require("node:child_process");
       const fs = require("node:fs");
       let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
         const g = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
         fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
         setInterval(()=>{}, 1000);
       });`,
    );
    const out = await attemptBrowserRender("http://127.0.0.1/x", cgroupGate(bin), { ...LIMITS, timeoutMs: 500 });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("TIMEOUT");
    expect(await waitForProcessGone(Number(await waitForFile(gpidFile)))).toBe(true);
    expect(attemptDirs()).toEqual([]);
  });

  it("bridge crash mid-attempt kills descendants and removes the attempt cgroup", async () => {
    const gpidFile = join(dir, "crash-gpid.txt");
    const bin = fakeBinary(
      "crash-child.cjs",
      `const { spawn } = require("node:child_process");
       const fs = require("node:fs");
       let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
         const g = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
         fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
         process.exit(1);
       });`,
    );
    const out = await attemptBrowserRender("http://127.0.0.1/x", cgroupGate(bin), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("INTERNAL");
    expect(await waitForProcessGone(Number(await waitForFile(gpidFile)))).toBe(true);
    expect(attemptDirs()).toEqual([]);
  });

  it("cancellation aborts the attempt and removes the attempt cgroup", async () => {
    const bin = fakeBinary(
      "cancel-hang.cjs",
      `let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{ setInterval(()=>{}, 1000); });`,
    );
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      cgroupGate(bin),
      LIMITS,
      ac.signal,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("TIMEOUT");
    expect(attemptDirs()).toEqual([]);
  });

  it("a root outside the cgroup2 mount fails the attempt closed (ISOLATION_UNAVAILABLE)", async () => {
    const bin = fakeBinary(
      "never.cjs",
      `let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{});`,
    );
    const gate: BrowserGateConfig = {
      binaryPath: bin,
      allowedHosts: ["127.0.0.1"],
      isolation: { mode: "cgroup", root: "/tmp/edgereader-not-a-cgroup", maxMemoryBytes: 128 * MIB, maxPids: 64, maxFds: 256, useNamespaces: false },
    };
    const out = await attemptBrowserRender("http://127.0.0.1/x", gate, LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("ISOLATION_UNAVAILABLE");
    expect(existsSync("/tmp/edgereader-not-a-cgroup")).toBe(false);
  });

  it("an impossibly small limit is attributed as RESOURCE_LIMIT (attach-time OOM), not ISOLATION_UNAVAILABLE", async () => {
    // Node's baseline RSS alone exceeds 4 MiB, so the kernel OOM-kills the
    // bridge while it is being charged into the cgroup — enforcement
    // working, not an unusable cgroup.
    const bin = fakeBinary(
      "attach-oom.cjs",
      `let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{ setInterval(()=>{}, 1000); });`,
    );
    const out = await attemptBrowserRender("http://127.0.0.1/x", cgroupGate(bin, 4), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
    expect(attemptDirs()).toEqual([]);
  });

  it("probeCgroupIsolation rehearses full containment on a prepared root", async () => {
    expect(await probeCgroupIsolation({ root, maxMemoryBytes: 128 * MIB })).toBe(true);
  });

  it("probeCgroupIsolation fails on a path outside the cgroup2 mount", async () => {
    expect(await probeCgroupIsolation({ root: "/tmp/edgereader-not-a-cgroup", maxMemoryBytes: 128 * MIB })).toBe(
      false,
    );
  });

  it("does not remove another instance's active cgroup", async () => {
    const other = join(root, "att-other-instance");
    mkdirSync(other);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      expect(sleeper.pid).toBeDefined();
      writeFileSync(join(other, "cgroup.procs"), String(sleeper.pid));
      expect(await probeCgroupIsolation({ root, maxMemoryBytes: 128 * MIB })).toBe(true);
      expect(readFileSync(join(other, "cgroup.procs"), "utf8")).toContain(String(sleeper.pid));
      process.kill(sleeper.pid as number, 0);
    } finally {
      sleeper.kill("SIGKILL");
      await new Promise<void>((done) => sleeper.once("close", () => done()));
      rmdirSync(other);
    }
  });

  it("runs initialization and rapid allocations inside the verified limits", async () => {
    const bin = fakeBinary("immediate.cjs", `
      const fs = require("node:fs");
      const membership = fs.readFileSync("/proc/self/cgroup", "utf8");
      if (!membership.includes("/att-")) process.exit(2);
      const blocks = Array.from({ length: 4 }, () => Buffer.alloc(8 * 1024 * 1024, 1));
      process.stdin.resume();
      process.stdin.on("end", () => console.log(JSON.stringify({
        version: 1, status: "ok", finalUrl: "http://127.0.0.1/",
        html: "<html>" + blocks.length + "</html>", elements: 0
      })));
    `);
    const out = await attemptBrowserRender("http://127.0.0.1/", cgroupGate(bin), LIMITS);
    expect(out).toMatchObject({ ok: true, html: "<html>4</html>" });
    expect(attemptDirs()).toEqual([]);
  });

  it("reads back memory, swap and OOM settings before launch", async () => {
    const group = createAttemptCgroup({ root, maxMemoryBytes: 128 * MIB });
    expect(group).not.toBeNull();
    if (!group) throw new Error("cgroup unavailable");
    try {
      expect(readFileSync(join(group.dir, "memory.max"), "utf8").trim()).toBe(String(128 * MIB));
      expect(readFileSync(join(group.dir, "memory.swap.max"), "utf8").trim()).toBe("0");
      expect(readFileSync(join(group.dir, "memory.oom.group"), "utf8").trim()).toBe("1");
    } finally {
      await group.destroy();
    }
  });
});
