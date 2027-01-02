/**
 * Real Rust executable startup under inherited hosted restrictions. Runs a
 * native ELF (the std-only probe fixture in apify/tests/fixtures/rust-hosted-probe,
 * not a Node script) through the hosted-container profile and verifies the
 * restrictions it inherited, the hardening parity with the strict launcher,
 * best-effort memory monitoring on controlled workloads, the absolute
 * deadline, descendant cleanup and startup validation. Requires no cgroup
 * v2 and never touches cgroupfs. Skipped when the fixture binary is absent
 * (CI builds it first); EDGEREADER_REQUIRE_HOSTED_PROBE=1 forbids skipping.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attemptBrowserRender, type BrowserGateConfig, type BrowserRenderLimits } from "../src/browser-adapter";
import { spawnHardened } from "../src/browser-cgroup";
import type { HostedMemoryObservation } from "../src/browser-hosted";
import { MIN_HOSTED_CONTAINER_MEMORY_MIB, validateHybridConfig } from "../src/hybrid-entry";

const PROBE = process.env.EDGEREADER_HOSTED_PROBE_BINARY ??
  new URL("./fixtures/rust-hosted-probe/target/release/edgereader-hosted-probe", import.meta.url).pathname;
const PRESENT = existsSync(PROBE);
if (process.env.EDGEREADER_REQUIRE_HOSTED_PROBE === "1" && !PRESENT) {
  throw new Error("required hosted-probe lane has no built Rust probe binary");
}

const MIB = 1024 * 1024;
const LIMITS: BrowserRenderLimits = { timeoutMs: 8_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024 };
const ROBOTS = { v: 1 as const, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }] };

interface ProbeReport {
  pid: number;
  ppid: number;
  pgid: number;
  nonewprivs: number;
  capinh: string;
  capprm: string;
  capeff: string;
  capamb: string;
  capbnd: string;
  nofile: string;
  envkeys: string;
  seccomp: number;
  vmhwm: string;
  vmrss: string;
  allocatedmib?: number;
  childpid?: number;
}

type HostedIsolation = Extract<BrowserGateConfig["isolation"], { mode: "hosted-container" }>;
const gate = (overrides: Partial<HostedIsolation> = {}): BrowserGateConfig => ({
  binaryPath: PROBE,
  allowedHosts: ["127.0.0.1"],
  isolation: { mode: "hosted-container", maxFds: 256, useNamespaces: false, rssMonitorBytes: null, ...overrides },
});

function reportOf(html: string): ProbeReport {
  const match = /<pre id="report">(.*?)<\/pre>/s.exec(html);
  if (!match?.[1]) throw new Error("probe report missing");
  return JSON.parse(match[1]) as ProbeReport;
}

function kib(value: string): number {
  return Number(/^(\d+) kB$/.exec(value)?.[1] ?? "0");
}

function statusField(name: string): string | null {
  const line = readFileSync("/proc/self/status", "utf8").split("\n").find((l) => l.startsWith(`${name}:`));
  return line ? (line.split(":")[1]?.trim() ?? null) : null;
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

describe.skipIf(!PRESENT)("real Rust executable: hosted-container startup", () => {
  it("starts under the inherited restrictions: NNP, RLIMIT_NOFILE, PATH-only env, own process group", async () => {
    const out = await attemptBrowserRender("http://127.0.0.1/report", gate(), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const report = reportOf(out.html);
    expect(report.nonewprivs).toBe(1);
    expect(report.nofile).toBe("256/256");
    expect(JSON.parse(report.envkeys)).toEqual(["PATH"]);
    expect(report.pgid).toBe(report.pid);
    // Capability sets are not silently altered: effective/inheritable/
    // permitted/ambient stay empty and the bounding set is what the parent
    // has (the launcher only drops it when EDGEREADER_BROWSER_ENFORCE_CAPS=1
    // and the host allows it).
    expect(report.capeff).toBe("0000000000000000");
    expect(report.capinh).toBe("0000000000000000");
    expect(report.capprm).toBe("0000000000000000");
    expect(report.capamb).toBe("0000000000000000");
    expect(report.capbnd).toBe(statusField("CapBnd"));
    expect(await waitForProcessGone(report.pid)).toBe(true);
  });

  it("applies the same launcher hardening as the strict cgroup profile", async () => {
    // The strict profile launches through spawnHardened as well (after the
    // cgroup join). Both must produce identical inherited restrictions.
    const direct = spawnHardened(PROBE, [], { maxFds: 256, useNamespaces: false });
    if (!direct) throw new Error("spawnHardened returned null");
    let output = "";
    direct.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    direct.stderr.resume();
    direct.stdin.end(`${JSON.stringify({ version: 1, url: "http://127.0.0.1/report", timeoutMs: 8000 })}\n`);
    const closed = new Promise<number>((done) => direct.once("close", (code) => done(code ?? -1)));
    expect(await closed).toBe(0);
    const strictReport = reportOf((JSON.parse(output.trim().split("\n").pop() ?? "{}") as { html: string }).html);
    const out = await attemptBrowserRender("http://127.0.0.1/report", gate(), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const hostedReport = reportOf(out.html);
    for (const key of ["nonewprivs", "nofile", "envkeys", "capinh", "capprm", "capeff", "capamb", "capbnd", "seccomp"] as const) {
      expect(hostedReport[key], key).toBe(strictReport[key]);
    }
  });

  it("honors the configured file-descriptor limit", async () => {
    const out = await attemptBrowserRender("http://127.0.0.1/report", gate({ maxFds: 192 }), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out.ok).toBe(true);
    if (out.ok) expect(reportOf(out.html).nofile).toBe("192/192");
  });

  it("startup validation succeeds for a real executable without any cgroup delegation", async () => {
    const validated = await validateHybridConfig({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: PROBE,
      EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
      EDGEREADER_BROWSER_ISOLATION: "hosted-container",
      EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: String(MIN_HOSTED_CONTAINER_MEMORY_MIB),
    }, { detectOuterMemoryLimit: () => null });
    expect(validated.isolation).toEqual({ mode: "hosted-container", maxFds: 256, useNamespaces: false, rssMonitorBytes: null });
    const out = await attemptBrowserRender("http://127.0.0.1/report", validated, { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out.ok).toBe(true);
  });
});

describe.skipIf(!PRESENT)("real Rust executable: best-effort memory monitoring on controlled workloads", () => {
  it("terminates a resident allocation observed above the threshold", async () => {
    const observations: HostedMemoryObservation[] = [];
    const out = await attemptBrowserRender("http://127.0.0.1/alloc/48/1500", gate({ rssMonitorBytes: 16 * MIB }), {
      ...LIMITS, robotsSnapshot: ROBOTS,
      onMemoryObservation: (observation) => observations.push(observation),
    });
    expect(out).toEqual({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED", message: "Browser resource limit exceeded." });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ breached: true });
    expect(observations[0]?.peakRssBytes).toBeGreaterThan(16 * MIB);
  });

  it("records peaks below the threshold without interfering", async () => {
    const observations: HostedMemoryObservation[] = [];
    const out = await attemptBrowserRender("http://127.0.0.1/alloc/48/300", gate({ rssMonitorBytes: 256 * MIB }), {
      ...LIMITS, robotsSnapshot: ROBOTS,
      onMemoryObservation: (observation) => observations.push(observation),
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const report = reportOf(out.html);
    expect(report.allocatedmib).toBe(48);
    expect(kib(report.vmhwm)).toBeGreaterThanOrEqual(48 * 1024);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ breached: false });
    expect(observations[0]?.samples).toBeGreaterThanOrEqual(1);
    expect(observations[0]?.peakRssBytes).toBeGreaterThanOrEqual(48 * MIB);
    expect(observations[0]?.peakRssBytes).toBeLessThanOrEqual(256 * MIB);
  });

  it("a hanging allocation is bounded by the absolute deadline", async () => {
    const started = Date.now();
    const out = await attemptBrowserRender("http://127.0.0.1/alloc/32/0/hang", gate(), { ...LIMITS, timeoutMs: 300, robotsSnapshot: ROBOTS });
    expect(out).toMatchObject({ ok: false, code: "TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe.skipIf(!PRESENT)("real Rust executable: descendant cleanup", () => {
  it("kills a child that shares the bridge's stdio when the bridge exits", async () => {
    const out = await attemptBrowserRender("http://127.0.0.1/child/30", gate(), { ...LIMITS, robotsSnapshot: ROBOTS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const child = reportOf(out.html).childpid;
    expect(child).toBeGreaterThan(0);
    expect(await waitForProcessGone(child as number)).toBe(true);
  });
});
