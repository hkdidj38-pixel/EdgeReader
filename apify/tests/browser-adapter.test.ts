/**
 * Browser adapter boundary tests with fake bridge executables (temp scripts):
 * gate construction from env, spawn limits, timeout kill, oversized stdout,
 * malformed output, sanitized error mapping. The real binary is exercised in
 * browser-security.test.ts.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attemptBrowserRender, browserGateFromEnv } from "../src/browser-adapter";

let dir = "";

function fakeBinary(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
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
    expect(gate).toEqual({ binaryPath: "/bin/true", allowedHosts: ["fixture.test", "127.0.0.1"] });
  });
});

describe("attemptBrowserRender concurrency cap (G6)", () => {
  it("fails fast beyond MAX_CONCURRENT_BROWSER_ATTEMPTS concurrent spawns", async () => {
    const bin = fakeBinary("sleepy.mjs", `
      let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
        const req=JSON.parse(d);
        setTimeout(()=>console.log(JSON.stringify({version:1,status:"ok",finalUrl:req.url,html:"<html>hi</html>",elements:1})), 400);
      });`);
    const gate = { binaryPath: bin, allowedHosts: ["127.0.0.1"] };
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

  it.skipIf(process.platform !== "linux")(
    "kills a bridge process exceeding the RSS ceiling with RESOURCE_LIMIT_EXCEEDED",
    async () => {
      const bin = fakeBinary("hog.mjs", `
        const b = Buffer.alloc(300 * 1024 * 1024, 1);
        let d = ""; process.stdin.on("data", c => d += c);
        setTimeout(() => console.log(JSON.stringify({version:1,status:"ok",finalUrl:"http://127.0.0.1:9/",html:"<html></html>",elements:0})), 30000);
      `);
      const gate = { binaryPath: bin, allowedHosts: ["127.0.0.1"] };
      const started = Date.now();
      const out = await attemptBrowserRender("http://127.0.0.1:9/hog", gate, { timeoutMs: 20_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024 });
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
      expect(Date.now() - started).toBeLessThan(10_000);
    },
  );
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
      { binaryPath: bin, allowedHosts: ["127.0.0.1"] },
      LIMITS,
    );
    expect(out).toEqual({ ok: true, finalUrl: "http://127.0.0.1:9/x", html: "<html>hi</html>", elements: 3 });
  });

  it("refuses non-allowlisted hosts without spawning", async () => {
    const bin = fakeBinary("never.mjs", `console.log("{}")`);
    const out = await attemptBrowserRender(
      "http://93.184.216.34/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"] },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("POLICY_DENIED");
  });

  it("refuses an empty allowlist without spawning", async () => {
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: "/nonexistent/edgereader-browser", allowedHosts: [] },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("POLICY_DENIED");
  });

  it("pinned gate with empty allowlist still spawns (proxy classifier governs)", async () => {
    const bin = fakeBinary("pinned.mjs", `
      let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
        const req=JSON.parse(d);
        console.log(JSON.stringify({version:1,status:"ok",finalUrl:req.url,html:"<html>pinned:"+String(req.enforcePinned)+"</html>",elements:1}));
      });`);
    const out = await attemptBrowserRender(
      "http://93.184.216.34/x",
      { binaryPath: bin, allowedHosts: [], pinned: true },
      LIMITS,
    );
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.html).toContain("pinned:true");
  });

  it("browserGateFromEnv parses pinned flag", () => {
    const gate = browserGateFromEnv({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: "/bin/true",
      EDGEREADER_BROWSER_PINNED: "1",
    });
    expect(gate?.pinned).toBe(true);
    const unpinned = browserGateFromEnv({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: "/bin/true",
    });
    expect(unpinned?.pinned).toBeUndefined();
  });

  it("maps bridge errors to sanitized fixed messages", async () => {
    const bin = fakeBinary("err.mjs", `
      process.stdin.resume(); process.stdin.on("end",()=>{
        console.log(JSON.stringify({version:1,status:"error",error:{code:"POLICY_DENIED",message:"leaked internal detail"}}));
      });`);
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: bin, allowedHosts: ["127.0.0.1"] },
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
      { binaryPath: bin, allowedHosts: ["127.0.0.1"] },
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
      { binaryPath: bin, allowedHosts: ["127.0.0.1"] },
      { ...LIMITS, maxSerializedBytes: 1024 },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("missing binary is a structured INTERNAL failure", async () => {
    const out = await attemptBrowserRender(
      "http://127.0.0.1/x",
      { binaryPath: "/nonexistent/edgereader-browser", allowedHosts: ["127.0.0.1"] },
      LIMITS,
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("INTERNAL");
  });
});
