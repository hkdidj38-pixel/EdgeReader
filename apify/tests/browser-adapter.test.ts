/**
 * Browser adapter boundary tests with fake bridge executables (temp scripts):
 * gate construction from env, spawn limits, timeout kill, oversized stdout,
 * malformed output, sanitized error mapping. The real binary is exercised in
 * browser-security.test.ts.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attemptBrowserRender, browserGateFromEnv, type BrowserGateConfig } from "../src/browser-adapter";

let dir = "";

function fakeBinary(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "edgereader-fake-bridge-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const LIMITS = { timeoutMs: 2_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024 };

describe("browserGateFromEnv", () => {
  it("disabled by default and unless exactly \"1\"", () => {
    expect(browserGateFromEnv({})).toBeNull();
    expect(browserGateFromEnv({ EDGEREADER_BROWSER_ENABLED: "0" })).toBeNull();
    expect(browserGateFromEnv({ EDGEREADER_BROWSER_ENABLED: "true" })).toBeNull();
  });

  it("requires a binary path when enabled", () => {
    expect(browserGateFromEnv({ EDGEREADER_BROWSER_ENABLED: "1" })).toBeNull();
  });

  it("stays disabled when the configured binary does not exist (static image)", () => {
    expect(
      browserGateFromEnv({
        EDGEREADER_BROWSER_ENABLED: "1",
        EDGEREADER_BROWSER_BINARY: "/usr/local/bin/edgereader-browser",
        EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
      }),
    ).toBeNull();
  });

  it("parses allowed hosts (trimmed, lowercased, empties dropped)", () => {
    const gate = browserGateFromEnv({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: "/bin/true",
      EDGEREADER_BROWSER_ALLOWED_HOSTS: " Fixture.Test ,127.0.0.1,,",
    });
    expect(gate).toEqual({
      binaryPath: "/bin/true",
      allowedHosts: ["fixture.test", "127.0.0.1"],
      pinned: true,
      isolation: {
        mode: "cgroup",
        root: "/sys/fs/cgroup/edgereader-browser",
        maxMemoryBytes: 256 * 1024 * 1024,
        maxPids: 64,
        maxFds: 256,
        useNamespaces: false,
      },
    });
  });
});

describe("attemptBrowserRender concurrency cap (G6)", () => {
  it("fails fast beyond MAX_CONCURRENT_BROWSER_ATTEMPTS concurrent spawns", async () => {
    const bin = fakeBinary("sleepy.mjs", `
      let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
        const req=JSON.parse(d);
        setTimeout(()=>console.log(JSON.stringify({version:1,status:"ok",finalUrl:req.url,html:"<html>hi</html>",elements:1})), 400);
      });`);
    const gate: BrowserGateConfig = { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } };
    const started = Date.now();
    const results = await Promise.all([
      attemptBrowserRender("http://127.0.0.1:9/a", gate, LIMITS),
      attemptBrowserRender("http://127.0.0.1:9/b", gate, LIMITS),
      attemptBrowserRender("http://127.0.0.1:9/c", gate, LIMITS),
    ]);
    const ok = results.filter((r) => r.ok);
    const limited = results.filter((r) => !r.ok && r.code === "RESOURCE_LIMIT_EXCEEDED");
    expect(ok).toHaveLength(1);
    expect(limited).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(900);
  });


});

describe("attemptBrowserRender", () => {
  it("parses a well-formed bridge response", async () => {
    const bin = fakeBinary("ok.mjs", `
      let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
        const req=JSON.parse(d);
        console.log(JSON.stringify({version:1,status:"ok",finalUrl:req.url,html:"<html>hi</html>",elements:3}));
      });`);
    const out = await attemptBrowserRender(
      "http://127.0.0.1:9/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out).toEqual({ ok: true, finalUrl: "http://127.0.0.1:9/x", html: "<html>hi</html>", elements: 3 });
  });

  it("refuses non-allowlisted hosts without spawning", async () => {
    const bin = fakeBinary("never.mjs", `console.log("{}")`);
    const out = await attemptBrowserRender(
      "http://93.184.216.34/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("POLICY_DENIED");
  });

  it("refuses an empty allowlist without spawning", async () => {
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: "/nonexistent/edgereader-browser", allowedHosts: [], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("POLICY_DENIED");
  });

  it("denies an empty allowlist even when pinning is requested", async () => {
    const out = await attemptBrowserRender(
      "http://93.184.216.34/x",
      { binaryPath: "/nonexistent", allowedHosts: [], pinned: true, isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out).toMatchObject({ ok: false, code: "POLICY_DENIED" });
  });

  it("requires an explicit host list and never enables RSS-only isolation", () => {
    const env = { EDGEREADER_BROWSER_ENABLED: "1", EDGEREADER_BROWSER_BINARY: "/bin/true" };
    expect(browserGateFromEnv(env)).toBeNull();
    expect(browserGateFromEnv({ ...env, EDGEREADER_BROWSER_ALLOWED_HOSTS: "example.com",
      EDGEREADER_BROWSER_ISOLATION: "rss-only", EDGEREADER_BROWSER_EXPERIMENTAL_FIXTURES: "1" })).toBeNull();
    expect(browserGateFromEnv({ ...env, EDGEREADER_BROWSER_ALLOWED_HOSTS: "example.com" })?.pinned).toBe(true);
  });

  it("resolves only strict cgroup configuration", () => {
    const env = { EDGEREADER_BROWSER_ENABLED: "1", EDGEREADER_BROWSER_BINARY: "/bin/true",
      EDGEREADER_BROWSER_ALLOWED_HOSTS: "example.com" };
    expect(browserGateFromEnv(env)?.isolation).toEqual({
      mode: "cgroup", root: "/sys/fs/cgroup/edgereader-browser", maxMemoryBytes: 256 * 1024 * 1024,
      maxPids: 64, maxFds: 256, useNamespaces: false,
    });
    expect(browserGateFromEnv({ ...env, EDGEREADER_BROWSER_MEMORY_MAX_MIB: "banana" })).toBeNull();
  });

  it("maps bridge errors to sanitized fixed messages", async () => {
    const bin = fakeBinary("err.mjs", `
      process.stdin.resume(); process.stdin.on("end",()=>{
        console.log(JSON.stringify({version:1,status:"error",error:{code:"POLICY_DENIED",message:"leaked internal detail"}}));
      });`);
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out).toEqual({
      ok: false,
      code: "POLICY_DENIED",
      message: "Browser destination not allowlisted.",
    });
  });

  it("kills a hanging bridge at the deadline", async () => {
    const bin = fakeBinary("hang.mjs", `setInterval(()=>{},1000);`);
    const started = Date.now();
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      { ...LIMITS, timeoutMs: 200 },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("TIMEOUT");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("rejects oversized stdout", async () => {
    const bin = fakeBinary("big.mjs", `
      process.stdin.resume(); process.stdin.on("end",()=>{
        console.log(JSON.stringify({version:1,status:"ok",finalUrl:"http://127.0.0.1/",html:"x".repeat(2_000_000),elements:1}));
      });`);
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      { ...LIMITS, maxSerializedBytes: 1024 },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("missing binary is a structured INTERNAL failure", async () => {
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: "/nonexistent/edgereader-browser", allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("INTERNAL");
  });
});

describe("attemptBrowserRender process lifecycle", () => {
  /** SIGKILL delivery is asynchronous: poll until the pid is really gone. */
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

  it.skipIf(process.platform === "win32")(
    "kills descendant processes of a hanging bridge at the deadline",
    async () => {
      const gpidFile = join(dir, "gpid-timeout.txt");
      const bin = fakeBinary(
        "hang-with-child.cjs",
        `
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        const g = spawn("sleep", ["30"], { stdio: "ignore" });
        fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
        setInterval(() => {}, 1000);
      `,
      );
      const started = Date.now();
      const out = await attemptBrowserRender(
        "http://127.0.0.1/x",
        { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
        { ...LIMITS, timeoutMs: 300 },
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("TIMEOUT");
      expect(Date.now() - started).toBeLessThan(5_000);
      // Descendant must be dead: the group kill reached the grandchild.
      const gpid = Number(readFileSync(gpidFile, "utf8"));
      expect(Number.isInteger(gpid) && gpid > 0).toBe(true);
      expect(await waitForProcessGone(gpid)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "kills descendants when the bridge crashes mid-attempt",
    async () => {
      const gpidFile = join(dir, "gpid-crash.txt");
      const bin = fakeBinary(
        "crash-with-child.cjs",
        `
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        const g = spawn("sleep", ["30"], { stdio: "ignore" });
        fs.writeFileSync(${JSON.stringify(gpidFile)}, String(g.pid));
        let d = "";
        process.stdin.on("data", (c) => (d += c)).on("end", () => {
          process.exit(1);
        });
      `,
      );
      const out = await attemptBrowserRender(
        "http://127.0.0.1/x",
        { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
        LIMITS,
      );
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("INTERNAL");
      const gpid = Number(readFileSync(gpidFile, "utf8"));
      expect(await waitForProcessGone(gpid)).toBe(true);
    },
  );

  it("a bridge that exits before reading stdin fails structured, not fatally", async () => {
    const bin = fakeBinary("instant-exit.cjs", "process.exit(7);");
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("INTERNAL");
    // The Node service survived and can still complete a normal attempt.
    const okBin = fakeBinary(
      "ok-after-instant-exit.cjs",
      `
      let d = "";
      process.stdin.on("data", (c) => (d += c)).on("end", () => {
        console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html: "<html>ok</html>", elements: 0 }));
      });
    `,
    );
    const after = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: okBin, allowedHosts: ["127.0.0.1"], isolation: { mode: "test-process-group", useNamespaces: false } },
      LIMITS,
    );
    expect(after.ok).toBe(true);
  });
});

describe("cancellation before launch", () => {
  it("handles an already-aborted signal with process handlers installed", async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await attemptBrowserRender("http://127.0.0.1/x", {
      binaryPath: "/nonexistent/edgereader-browser", allowedHosts: ["127.0.0.1"],
      isolation: { mode: "test-process-group", useNamespaces: false },
    }, LIMITS, controller.signal);
    expect(out).toMatchObject({ ok: false, code: "TIMEOUT" });
  });
});
