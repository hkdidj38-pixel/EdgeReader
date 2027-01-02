/**
 * Experimental hosted-container isolation profile (no cgroup delegation):
 * explicit selection and unknown-mode rejection, no automatic downgrade,
 * strict network policy, inherited hardening, bounded process-group
 * teardown on success, timeout, cancellation and crash, the concurrency
 * cap, best-effort RSS monitoring, the cleanup circuit breaker, and the
 * documented limits of process groups. Hermetic fake bridges (temp
 * scripts); the real Rust executable is covered in browser-hosted-rust.test.ts.
 * Runs on hosts without cgroup v2 and never touches cgroupfs.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  attemptBrowserRender,
  BROWSER_ISOLATION_MODES,
  browserContainmentHealthy,
  browserGateFromEnv,
  type BrowserGateConfig,
  type BrowserRenderLimits,
} from "../src/browser-adapter";
import {
  ancestorDirs,
  decodeMountField,
  detectOuterMemoryLimit,
  detectOuterMemoryLimitFrom,
  parseCgroupMounts,
  parseOwnCgroup,
  probeHostedIsolation,
  readFiniteLimitText,
  readProcessGroupRss,
  relativeToMount,
  resolveOuterMemoryLimit,
  type HostedMemoryObservation,
} from "../src/browser-hosted";

const MIB = 1024 * 1024;
const LIMITS: BrowserRenderLimits = { timeoutMs: 2_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024 };
const ROBOTS = { v: 1 as const, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }] };
const BASE_ENV = {
  EDGEREADER_BROWSER_ENABLED: "1",
  EDGEREADER_BROWSER_BINARY: "/bin/true",
  EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
};
type HostedIsolation = Extract<BrowserGateConfig["isolation"], { mode: "hosted-container" }>;

/** Hosted gate with monitoring off unless stated otherwise. */
function hostedGate(binaryPath: string, overrides: Partial<HostedIsolation> = {}): BrowserGateConfig {
  return {
    binaryPath,
    allowedHosts: ["127.0.0.1"],
    isolation: { mode: "hosted-container", maxFds: 256, useNamespaces: false, rssMonitorBytes: null, ...overrides },
  };
}

let dir = "";

/**
 * Fake bridge: a Node script with a shebang, executable, in the temp dir.
 * `body` runs after the request was parsed (`req`) and must call `respond()`
 * to emit a well-formed bridge response (or never call it to hang).
 * `responding()` is true once respond() was called.
 */
function fakeBridge(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require("node:fs");
let d = "";
let responded = false;
const respond = () => {
  responded = true;
  console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: req.url, html: "<html>ok</html>", elements: 0 }));
};
let req;
process.stdin.on("data", (c) => (d += c)).on("end", () => {
  req = JSON.parse(d);
  ${body}
});
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** Bridge that answers immediately. */
function okBridge(name: string): string {
  return fakeBridge(name, "respond();");
}

/** Bridge that touches `mib` MiB, holds them for `holdMs`, then answers. */
function allocatingBridge(name: string, mib: number, holdMs: number): string {
  return fakeBridge(name, `
const held = Buffer.alloc(${mib} * 1024 * 1024, 1);
setTimeout(() => respond(), ${holdMs});`);
}

/** Poll until the pid is gone or a zombie (SIGKILL delivery is asynchronous). */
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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
  } catch {
    return false;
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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "edgereader-hosted-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("hosted-container isolation: operator selection", () => {
  it("is selected only by its exact name and keeps monitoring off by default", () => {
    const gate = browserGateFromEnv({ ...BASE_ENV, EDGEREADER_BROWSER_ISOLATION: "hosted-container" });
    expect(gate).toEqual({
      binaryPath: "/bin/true",
      allowedHosts: ["127.0.0.1"],
      pinned: true,
      isolation: { mode: "hosted-container", maxFds: 256, useNamespaces: false, rssMonitorBytes: null },
    });
  });

  it("advertises exactly two operator-selectable profiles; the default stays strict cgroup", () => {
    expect(BROWSER_ISOLATION_MODES).toEqual(["cgroup", "hosted-container"]);
    for (const env of [{}, { EDGEREADER_BROWSER_ISOLATION: "cgroup" }, { EDGEREADER_BROWSER_ISOLATION: "" }]) {
      expect(browserGateFromEnv({ ...BASE_ENV, ...env })?.isolation.mode).toBe("cgroup");
    }
  });

  it("rejects unknown modes (including the retired rss-only and the fixture mode) instead of guessing", () => {
    for (const value of [
      "rss-only", "hosted", "Hosted-Container", "hosted-container ", " hosted-container", "HOSTED-CONTAINER",
      "auto", "cgroups", "container", "test-process-group", "none", "1",
    ]) {
      expect(browserGateFromEnv({ ...BASE_ENV, EDGEREADER_BROWSER_ISOLATION: value }), value).toBeNull();
    }
  });

  it("rejects cgroup-only knobs in hosted-container mode rather than ignoring them", () => {
    for (const knob of [
      { EDGEREADER_CGROUP_ROOT: "/sys/fs/cgroup/edgereader-browser" },
      { EDGEREADER_BROWSER_MEMORY_MAX_MIB: "256" },
      { EDGEREADER_BROWSER_MAX_PIDS: "64" },
    ]) {
      expect(browserGateFromEnv({ ...BASE_ENV, EDGEREADER_BROWSER_ISOLATION: "hosted-container", ...knob })).toBeNull();
    }
  });

  it("validates the hosted knobs it does accept", () => {
    const hosted = { ...BASE_ENV, EDGEREADER_BROWSER_ISOLATION: "hosted-container" };
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_MAX_FDS: "192" })?.isolation).toMatchObject({ maxFds: 192 });
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_MAX_FDS: "0" })).toBeNull();
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_MAX_FDS: "many" })).toBeNull();
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_RSS_MONITOR_MIB: "128" })?.isolation).toMatchObject({
      rssMonitorBytes: 128 * MIB,
    });
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_RSS_MONITOR_MIB: "15" })).toBeNull();
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_RSS_MONITOR_MIB: "lots" })).toBeNull();
    expect(browserGateFromEnv({ ...hosted, EDGEREADER_BROWSER_USE_NAMESPACES: "1" })?.isolation).toMatchObject({
      useNamespaces: true,
    });
  });

  it("still requires an explicit allowlist and an existing executable", () => {
    expect(browserGateFromEnv({ ...BASE_ENV, EDGEREADER_BROWSER_ISOLATION: "hosted-container", EDGEREADER_BROWSER_ALLOWED_HOSTS: "" })).toBeNull();
    expect(browserGateFromEnv({
      ...BASE_ENV, EDGEREADER_BROWSER_ISOLATION: "hosted-container", EDGEREADER_BROWSER_BINARY: "/nonexistent/bridge",
    })).toBeNull();
  });
});

describe("hosted-container isolation: no automatic downgrade", () => {
  it("a cgroup gate on a host without cgroup v2 fails closed instead of spawning through the hosted path", async () => {
    const marker = join(dir, "cgroup-spawned.txt");
    const bin = fakeBridge("never-cgroup.cjs", `fs.writeFileSync(${JSON.stringify(marker)}, "1"); respond();`);
    const gate: BrowserGateConfig = {
      binaryPath: bin,
      allowedHosts: ["127.0.0.1"],
      isolation: { mode: "cgroup", root: "/sys/fs/cgroup/edgereader-browser", maxMemoryBytes: 128 * MIB, maxPids: 64, maxFds: 256, useNamespaces: false },
    };
    const out = await attemptBrowserRender("http://127.0.0.1/x", gate, { ...LIMITS, robotsSnapshot: ROBOTS });
    if (!existsSync("/sys/fs/cgroup/cgroup.controllers")) {
      // No cgroup v2 here: the strict profile is unavailable and nothing ran.
      expect(out).toMatchObject({ ok: false, code: "ISOLATION_UNAVAILABLE" });
      expect(existsSync(marker)).toBe(false);
      expect(browserContainmentHealthy()).toBe(true);
    } else {
      // cgroup v2 host: the strict profile either launched the bridge through
      // the cgroup launcher (marker written) or failed closed as unavailable.
      if (out.ok) expect(existsSync(marker)).toBe(true);
      else expect(out.code).toBe("ISOLATION_UNAVAILABLE");
    }
    // An invalid strict configuration is rejected outright, never reinterpreted.
    expect(browserGateFromEnv({ ...BASE_ENV, EDGEREADER_BROWSER_MEMORY_MAX_MIB: "banana" })).toBeNull();
    expect(browserGateFromEnv({ ...BASE_ENV, EDGEREADER_BROWSER_MEMORY_MAX_MIB: "banana", EDGEREADER_BROWSER_ISOLATION: "cgroup" })).toBeNull();
  });

  it("applies the strict network policy: robots snapshot, standard ports, allowlist, no credentials", async () => {
    const marker = join(dir, "policy-spawned.txt");
    const bin = fakeBridge("never-policy.cjs", `fs.writeFileSync(${JSON.stringify(marker)}, "1"); respond();`);
    const cases: Array<[string, BrowserRenderLimits]> = [
      ["http://127.0.0.1/x", { ...LIMITS }],
      ["http://127.0.0.1:8080/x", { ...LIMITS, robotsSnapshot: ROBOTS }],
      ["http://93.184.216.34/x", { ...LIMITS, robotsSnapshot: ROBOTS }],
      ["http://user:pw@127.0.0.1/x", { ...LIMITS, robotsSnapshot: ROBOTS }],
      ["file:///etc/passwd", { ...LIMITS, robotsSnapshot: ROBOTS }],
    ];
    for (const [url, limits] of cases) {
      const out = await attemptBrowserRender(url, hostedGate(bin), limits);
      expect(out, url).toEqual({ ok: false, code: "POLICY_DENIED", message: "Browser destination not allowlisted." });
    }
    const emptyAllowlist = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: bin, allowedHosts: [], isolation: { mode: "hosted-container", maxFds: 256, useNamespaces: false, rssMonitorBytes: null } },
      { ...LIMITS, robotsSnapshot: ROBOTS },
    );
    expect(emptyAllowlist).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("hosted-container isolation: attempts and teardown", () => {
  it("runs a bridge in a detached process group that is gone when the attempt settles", async () => {
    const reportFile = join(dir, "group-report.json");
    const bin = fakeBridge("group.cjs", `
const stat = fs.readFileSync("/proc/self/stat", "utf8");
const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
const nofile = /^Max open files\\s+(\\d+)\\s+(\\d+)/m.exec(fs.readFileSync("/proc/self/limits", "utf8")).slice(1);
const env = Object.keys(process.env).sort();
const nnp = /^NoNewPrivs:\\s+1$/m.test(fs.readFileSync("/proc/self/status", "utf8"));
fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ pid: process.pid, pgid: Number(fields[2]), nofile, env, nnp }));
const child = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" });
child.unref();
respond();`);
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin, { maxFds: 192 }), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out).toEqual({ ok: true, finalUrl: "http://127.0.0.1/x", html: "<html>ok</html>", elements: 0 });
    const report = JSON.parse(await waitForFile(reportFile)) as { pid: number; pgid: number; nofile: string[]; env: string[]; nnp: boolean };
    // Inherited hardening: NNP, RLIMIT_NOFILE from the hosted configuration,
    // PATH-only environment, leader of its own (detached) process group.
    expect(report.nnp).toBe(true);
    expect(report.nofile).toEqual(["192", "192"]);
    expect(report.env).toEqual(["PATH"]);
    expect(report.pgid).toBe(report.pid);
    expect(await waitForProcessGone(report.pid)).toBe(true);
    expect(browserContainmentHealthy()).toBe(true);
  });

  it("kills a hanging bridge and its in-group descendants at the absolute deadline", async () => {
    const gpidFile = join(dir, "timeout-gpid.txt");
    const bin = fakeBridge("hang-child.cjs", `
const g = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
setInterval(() => {}, 1000);`);
    const started = Date.now();
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin), { ...LIMITS, timeoutMs: 300, robotsSnapshot: ROBOTS });
    expect(out).toEqual({ ok: false, code: "TIMEOUT", message: "Browser execution timed out." });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await waitForProcessGone(Number(await waitForFile(gpidFile)))).toBe(true);
    expect(browserContainmentHealthy()).toBe(true);
  });

  it("cancellation aborts the attempt and confirms the group is gone", async () => {
    const gpidFile = join(dir, "cancel-gpid.txt");
    const bin = fakeBridge("cancel-child.cjs", `
const g = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin), { ...LIMITS, robotsSnapshot: ROBOTS }, controller.signal);
    expect(out).toMatchObject({ ok: false, code: "TIMEOUT" });
    expect(await waitForProcessGone(Number(await waitForFile(gpidFile)))).toBe(true);
    expect(browserContainmentHealthy()).toBe(true);
  });

  it("a bridge crash mid-attempt still kills its descendants", async () => {
    const gpidFile = join(dir, "crash-gpid.txt");
    const bin = fakeBridge("crash-child.cjs", `
const g = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
process.exit(1);`);
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out).toMatchObject({ ok: false, code: "INTERNAL" });
    expect(await waitForProcessGone(Number(await waitForFile(gpidFile)))).toBe(true);
    expect(browserContainmentHealthy()).toBe(true);
  });

  it("allows one concurrent attempt and fails the rest fast; the slot is released afterwards", async () => {
    const bin = fakeBridge("slow.cjs", "setTimeout(() => respond(), 400);");
    const results = await Promise.all([
      attemptBrowserRender("http://127.0.0.1/a", hostedGate(bin), { ...LIMITS, robotsSnapshot: ROBOTS }),
      attemptBrowserRender("http://127.0.0.1/b", hostedGate(bin), { ...LIMITS, robotsSnapshot: ROBOTS }),
      attemptBrowserRender("http://127.0.0.1/c", hostedGate(bin), { ...LIMITS, robotsSnapshot: ROBOTS }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === "RESOURCE_LIMIT_EXCEEDED")).toHaveLength(2);
    const after = await attemptBrowserRender("http://127.0.0.1/d", hostedGate(okBridge("ok-after-slow.cjs")), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(after.ok).toBe(true);
  });

  it("preserves the serialized-output ceiling as a structured resource failure", async () => {
    const bin = fakeBridge("big.cjs", `
console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: req.url, html: "x".repeat(2_000_000), elements: 1 }));
responded = true;`);
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin), {
      ...LIMITS, maxSerializedBytes: 1024, robotsSnapshot: ROBOTS,
    });
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    expect(browserContainmentHealthy()).toBe(true);
  });

  it("a missing executable is a structured failure, not a crash", async () => {
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      hostedGate("/nonexistent/edgereader-browser"),
      { ...LIMITS, robotsSnapshot: ROBOTS },
    );
    expect(out).toMatchObject({ ok: false, code: "INTERNAL" });
    expect(browserContainmentHealthy()).toBe(true);
  });
});

describe("hosted-container isolation: best-effort RSS/VmHWM monitoring", () => {
  it("terminates an attempt observed above the threshold with RESOURCE_LIMIT_EXCEEDED", async () => {
    const observations: HostedMemoryObservation[] = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = Date.now();
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(allocatingBridge("hog.cjs", 96, 3_000), { rssMonitorBytes: 32 * MIB }), {
      ...LIMITS, robotsSnapshot: ROBOTS,
      onMemoryObservation: (observation) => observations.push(observation),
    });
    expect(out).toEqual({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED", message: "Browser resource limit exceeded." });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ breached: true });
    expect(observations[0]?.peakRssBytes).toBeGreaterThan(32 * MIB);
    // Explicitly classified as best-effort in telemetry.
    const events = log.mock.calls.map((call) => JSON.parse(String(call[0])) as { event?: string; classification?: string });
    expect(events).toContainEqual(expect.objectContaining({ event: "browser-memory-threshold", classification: "best-effort" }));
    // The attempt was torn down and the service keeps serving.
    expect(browserContainmentHealthy()).toBe(true);
    const after = await attemptBrowserRender("http://127.0.0.1/y", hostedGate(okBridge("ok-after-hog.cjs")), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(after.ok).toBe(true);
  });

  it("records peaks below the threshold without interfering with a successful attempt", async () => {
    const observations: HostedMemoryObservation[] = [];
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(allocatingBridge("small-hog.cjs", 24, 300), { rssMonitorBytes: 256 * MIB }), {
      ...LIMITS, robotsSnapshot: ROBOTS,
      onMemoryObservation: (observation) => observations.push(observation),
    });
    expect(out.ok).toBe(true);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ breached: false });
    expect(observations[0]?.samples).toBeGreaterThanOrEqual(1);
    expect(observations[0]?.peakRssBytes).toBeGreaterThan(16 * MIB);
    expect(observations[0]?.peakRssBytes).toBeLessThanOrEqual(256 * MIB);
  });

  it("is off unless configured: the same allocation succeeds and no observation is reported", async () => {
    let observed = 0;
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(allocatingBridge("unmonitored-hog.cjs", 96, 300)), {
      ...LIMITS, robotsSnapshot: ROBOTS, onMemoryObservation: () => { observed++; },
    });
    expect(out.ok).toBe(true);
    expect(observed).toBe(0);
  });
});

describe("hosted-container isolation: documented process-group limits", () => {
  it("a descendant that calls setsid leaves the group and survives the group kill", async () => {
    const gpidFile = join(dir, "escaped-gpid.txt");
    const bin = fakeBridge("escape.cjs", `
const g = require("node:child_process").spawn("sleep", ["3"], { stdio: "ignore", detached: true });
g.unref(); // the bridge exits right after responding; the child stays behind
fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
respond();`);
    const out = await attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out.ok).toBe(true);
    const gpid = Number(await waitForFile(gpidFile));
    // Characterization, not a desired property: the escaped descendant is still
    // alive after the attempt settled. Only strict cgroup containment
    // (cgroup.kill) reaches it. Wait for its natural exit.
    expect(isAlive(gpid)).toBe(true);
    expect(browserContainmentHealthy()).toBe(true);
    expect(await waitForProcessGone(gpid, 10_000)).toBe(true);
  });
});

describe("hosted-container isolation: cleanup circuit breaker", () => {
  it("an escaped descendant holding the output pipe fails cleanup confirmation, latches TEARDOWN_FAILED and blocks further attempts", async () => {
    vi.resetModules();
    try {
      const adapter = await import("../src/browser-adapter");
      const gpidFile = join(dir, "holder-gpid.txt");
      const marker = join(dir, "after-latch.txt");
      // The holder inherits fd 1 (the adapter's stdout pipe) but starts a new
      // session, so the group kill cannot reach it and "close" never fires.
      // It must outlive deadline (200 ms + 2 s) plus the 2 s close grace.
      const bin = fakeBridge("holder.cjs", `
const g = require("node:child_process").spawn("sleep", ["7"], { stdio: ["ignore", 1, 1], detached: true });
fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
process.exit(0);`);
      const started = Date.now();
      const first = await adapter.attemptBrowserRender("http://127.0.0.1/x", hostedGate(bin), { ...LIMITS, timeoutMs: 200, robotsSnapshot: ROBOTS });
      expect(first).toMatchObject({ ok: false, code: "TEARDOWN_FAILED" });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(adapter.browserContainmentHealthy()).toBe(false);
      // Circuit open: the next attempt is denied without spawning.
      const second = await adapter.attemptBrowserRender(
        "http://127.0.0.1/x",
        hostedGate(fakeBridge("never-after-latch.cjs", `fs.writeFileSync(${JSON.stringify(marker)}, "1"); respond();`)),
        { ...LIMITS, robotsSnapshot: ROBOTS },
      );
      expect(second).toMatchObject({ ok: false, code: "TEARDOWN_FAILED" });
      expect(existsSync(marker)).toBe(false);
      // Let the escaped holder exit on its own; the group itself was confirmed gone.
      expect(await waitForProcessGone(Number(await waitForFile(gpidFile)), 10_000)).toBe(true);
    } finally {
      vi.resetModules();
    }
  });
});

describe("hosted-container helpers: cgroup hierarchy and mount mapping", () => {
  it("parses mountinfo for the cgroup v2 mount and the v1 memory controller, including escaped mount points", () => {
    const mountinfo = [
      "22 1 0:21 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime shared:5 - cgroup2 cgroup2 rw",
      "23 1 0:22 / /sys/fs/cgroup/memory rw,nosuid,nodev,noexec,relatime - cgroup cgroup rw,memory",
      "24 1 0:23 / /sys/fs/cgroup/cpu rw,nosuid,nodev,noexec,relatime - cgroup cgroup rw,cpu",
      "25 1 0:24 / /mnt/my\\040cgroup rw - cgroup cgroup rw,memory",
      "",
    ].join("\n");
    const mounts = parseCgroupMounts(mountinfo);
    expect(mounts.v2).toEqual({ mountPoint: "/sys/fs/cgroup", root: "/" });
    expect(mounts.v1Memory).toEqual({ mountPoint: "/sys/fs/cgroup/memory", root: "/" });
    expect(decodeMountField("a\\040b\\011c")).toBe("a b\tc");
    // Missing controllers return null instead of guessing.
    expect(parseCgroupMounts("")).toEqual({ v2: null, v1Memory: null });
    expect(parseCgroupMounts("1 0 0:1 / /x rw - ext4 /dev/sda rw")).toEqual({ v2: null, v1Memory: null });
  });

  it("parses the own cgroup path for v2 and the v1 memory controller", () => {
    const text = [
      "12:cpu,cpuacct:/kubepods/pod1/container1",
      "9:memory:/kubepods/pod1/container1",
      "0::/kubepods/pod1/container1",
      "",
    ].join("\n");
    expect(parseOwnCgroup(text)).toEqual({ v2: "/kubepods/pod1/container1", v1Memory: "/kubepods/pod1/container1" });
    expect(parseOwnCgroup("0::/\n")).toEqual({ v2: "/", v1Memory: null });
    expect(parseOwnCgroup("")).toEqual({ v2: null, v1Memory: null });
  });

  it("maps own cgroup paths through the mount root and walks ancestors deepest first", () => {
    expect(relativeToMount("/kubepods/pod1/container1", "/kubepods")).toBe("/pod1/container1");
    expect(relativeToMount("/kubepods", "/kubepods/")).toBe("/");
    expect(relativeToMount("/elsewhere", "/kubepods")).toBe("/elsewhere");
    expect(relativeToMount("", "/")).toBe("/");
    expect(ancestorDirs("/sys/fs/cgroup", "/a/b")).toEqual([
      "/sys/fs/cgroup/a/b", "/sys/fs/cgroup/a", "/sys/fs/cgroup",
    ]);
    expect(ancestorDirs("/sys/fs/cgroup", "/")).toEqual(["/sys/fs/cgroup"]);
    expect(ancestorDirs("/sys/fs/cgroup", "/a/../../etc")).toEqual([]);
    expect(readFiniteLimitText("max")).toBeNull();
    expect(readFiniteLimitText("0")).toBeNull();
    expect(readFiniteLimitText("9223372036854771712")).toBeNull();
    expect(readFiniteLimitText("536870912")).toBe(536_870_912);
  });

  it("detects the smallest finite v2 limit across a namespaced mount hierarchy", () => {
    const mountinfo = "30 1 0:26 /kubepods /host/cgroup rw - cgroup2 cgroup2 rw";
    const own = "0::/kubepods/pod1/container1";
    const limits: Record<string, string> = {
      "/host/cgroup/pod1/container1/memory.max": "max",
      "/host/cgroup/pod1/memory.max": "805306368",
      "/host/cgroup/memory.max": "536870912",
    };
    const detected = detectOuterMemoryLimitFrom(mountinfo, own, (dir, file) => limits[`${dir}/${file}`] ?? null);
    expect(detected).toEqual({ bytes: 536_870_912, source: "cgroup-v2" });
  });

  it("falls back to the v1 memory controller hierarchy and takes the smallest finite limit", () => {
    const mountinfo = "31 1 0:27 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory";
    const own = "9:memory:/pod1/container1\n0::/";
    const limits: Record<string, string> = {
      "/sys/fs/cgroup/memory/pod1/container1/memory.limit_in_bytes": "9223372036854771712",
      "/sys/fs/cgroup/memory/pod1/memory.limit_in_bytes": "1073741824",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "max",
    };
    const detected = detectOuterMemoryLimitFrom(mountinfo, own, (dir, file) => limits[`${dir}/${file}`] ?? null);
    expect(detected).toEqual({ bytes: 1_073_741_824, source: "cgroup-v1" });
  });

  it("rejects traversal paths and returns null when no finite limit exists", () => {
    const read = vi.fn(() => "536870912");
    expect(detectOuterMemoryLimitFrom(null, "9:memory:/../etc", read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(detectOuterMemoryLimitFrom("", "0::/", () => null)).toBeNull();
  });
});

describe("hosted-container helpers", () => {
  it("detects the outer memory limit read-only from the current cgroup (v2 or v1) or reports none", () => {
    const detected = detectOuterMemoryLimit();
    if (detected === null) return;
    expect(detected.bytes).toBeGreaterThan(0);
    expect(["cgroup-v2", "cgroup-v1"]).toContain(detected.source);
    // The value matches exactly one of the kernel files, read-only.
    const v1 = /^(\d+)$/m.exec(readFileSync("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8"))?.[1];
    const v2 = existsSync("/sys/fs/cgroup/memory.max") ? readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim() : "max";
    expect([v1 ? Number(v1) : null, v2 === "max" ? null : Number(v2)]).toContain(detected.bytes);
  });

  it("keeps a declared limit distinct from a detected one, applies the smaller value and fails closed on garbage", () => {
    const none = (): null => null;
    const GiB = 1024 * MIB;
    // Declared only: an operator assertion, labelled as such, nothing detected.
    expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "512" }, none)).toEqual({
      bytes: 512 * MIB, source: "declared", detectedBytes: null, declaredBytes: 512 * MIB,
    });
    // Detected only: the kernel value keeps its own label.
    expect(resolveOuterMemoryLimit({}, () => ({ bytes: 512 * MIB, source: "cgroup-v1" }))).toEqual({
      bytes: 512 * MIB, source: "cgroup-v1", detectedBytes: 512 * MIB, declaredBytes: null,
    });
    expect(resolveOuterMemoryLimit({}, none)).toBeNull();
    expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "" }, none)).toBeNull();
    for (const bad of ["lots", "0", "-1", "1.5", "70000"]) {
      expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: bad }, none), bad).toBeNull();
      // A malformed declaration fails closed even when a kernel limit exists.
      expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: bad }, () => ({ bytes: GiB, source: "cgroup-v2" })), bad).toBeNull();
    }
    // Both present: the smaller value is in force and keeps its own label. A
    // declaration never raises the limit above the kernel's and is never
    // reported as detected; a kernel limit never adopts the "declared" label.
    expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "512" }, () => ({ bytes: GiB, source: "cgroup-v2" }))).toEqual({
      bytes: 512 * MIB, source: "declared", detectedBytes: GiB, declaredBytes: 512 * MIB,
    });
    expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "1024" }, () => ({ bytes: 512 * MIB, source: "cgroup-v1" }))).toEqual({
      bytes: 512 * MIB, source: "cgroup-v1", detectedBytes: 512 * MIB, declaredBytes: GiB,
    });
    // Equal values: reported as detected, because that is what verified them.
    expect(resolveOuterMemoryLimit({ EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "512" }, () => ({ bytes: 512 * MIB, source: "cgroup-v2" }))).toEqual({
      bytes: 512 * MIB, source: "cgroup-v2", detectedBytes: 512 * MIB, declaredBytes: 512 * MIB,
    });
  });

  it("samples the resident set of a process group and ignores processes outside it", async () => {
    const child = spawn(process.execPath, ["-e", `
      const held = Buffer.alloc(48 * 1024 * 1024, 1);
      process.stdout.write("ready\\n");
      setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"], detached: true });
    try {
      await new Promise<void>((done, reject) => {
        child.once("error", reject);
        child.stdout.once("data", () => done());
      });
      if (child.pid === undefined) throw new Error("no pid");
      const sample = readProcessGroupRss(child.pid);
      expect(sample).not.toBeNull();
      expect(sample?.members).toBe(1);
      expect(sample?.rssBytes ?? 0).toBeGreaterThan(48 * MIB);
      expect(sample?.leaderHwmBytes ?? 0).toBeGreaterThanOrEqual(sample?.rssBytes ?? Number.MAX_SAFE_INTEGER);
      // The test runner is not part of that group.
      expect(readProcessGroupRss(child.pid)?.members ?? 0).toBeLessThan(
        readdirSync("/proc").filter((entry) => /^[0-9]+$/.test(entry)).length,
      );
      expect(readProcessGroupRss(0)).toBeNull();
      expect(readProcessGroupRss(-1)).toBeNull();
    } finally {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ }
      await new Promise<void>((done) => child.once("close", () => done()));
    }
  });

  it("rehearses the hardened launcher and bounded group teardown without cgroups", async () => {
    expect(await probeHostedIsolation({ maxFds: 256, useNamespaces: false })).toBe(true);
    expect(await probeHostedIsolation({ maxFds: 192, useNamespaces: false })).toBe(true);
  });
});

describe("hosted-container isolation: no cgroup access", () => {
  it("never calls the cgroup helpers during a hosted attempt", async () => {
    const calls = { create: 0, contained: 0, root: 0 };
    vi.doMock("../src/browser-cgroup", async (original) => {
      const actual = await original<typeof import("../src/browser-cgroup")>();
      return {
        ...actual,
        createAttemptCgroup: () => { calls.create++; return null; },
        ensureCgroupRoot: () => { calls.root++; return false; },
        spawnContained: () => { calls.contained++; return null; },
      };
    });
    try {
      vi.resetModules();
      const adapter = await import("../src/browser-adapter");
      const out = await adapter.attemptBrowserRender(
        "http://127.0.0.1/x",
        hostedGate(okBridge("cgroup-free.cjs")),
        { ...LIMITS, robotsSnapshot: ROBOTS },
      );
      expect(out.ok).toBe(true);
      expect(calls).toEqual({ create: 0, contained: 0, root: 0 });
    } finally {
      vi.doUnmock("../src/browser-cgroup");
      vi.resetModules();
    }
  });

  it("the hosted module imports no filesystem write API and no cgroup helper", () => {
    const source = readFileSync(new URL("../src/browser-hosted.ts", import.meta.url), "utf8");
    const fsImport = /import\s*\{([^}]*)\}\s*from\s*"node:fs"/.exec(source)?.[1] ?? "";
    const imported = fsImport.split(",").map((name) => name.trim().replace(/^type\s+/, "")).filter(Boolean);
    expect(imported.sort()).toEqual(["readFileSync", "readdirSync"]);
    expect(source).not.toMatch(/writeFileSync|mkdirSync|rmdirSync|unlinkSync|renameSync|appendFileSync|createWriteStream|W_OK/);
    expect(source).not.toMatch(/createAttemptCgroup|spawnContained|ensureCgroupRoot/);
  });
});
