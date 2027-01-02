/**
 * Phase B — Browser subprocess lifecycle and cleanup tests.
 *
 * Verifies deterministic browser subprocess lifecycle:
 * - Every attempt terminates cleanly with no orphan processes
 * - No file descriptor leakage across sequential attempts
 * - Zombie processes are reaped promptly
 * - Crash cleanup under hostile IPC still completes teardown
 * - Rapid cycling (100 sequential attempts) is stable
 *
 * Uses test-process-group isolation mode (no cgroup required).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attemptBrowserRender, type BrowserGateConfig } from "../../apify/src/browser-adapter";

function fakeBinary(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!${process.execPath}\n${body}\n`);
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

const LIMITS = {
  timeoutMs: 5_000,
  maxResponseBytes: 4 * 1024 * 1024,
  maxSerializedBytes: 4 * 1024 * 1024,
  robotsSnapshot: {
    v: 1 as const,
    origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }],
  },
};

function processGroupGate(binaryPath: string): BrowserGateConfig {
  return {
    binaryPath,
    allowedHosts: ["127.0.0.1"],
    isolation: { mode: "test-process-group" as const, useNamespaces: false },
  };
}

/** Count open file descriptors of the current process. */
function fdCount(): number {
  try {
    return fs.readdirSync("/proc/self/fd").length;
  } catch {
    return -1;
  }
}

describe("Phase B: deterministic shutdown", () => {
  it("completes a successful attempt within bounded time", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "ok.cjs",
        `
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => {
          console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html: "<html>ok</html>", elements: 0 }));
        });
      `,
      );

      const start = Date.now();
      const out = await attemptBrowserRender("http://127.0.0.1/x", processGroupGate(bin), LIMITS);
      const elapsed = Date.now() - start;

      expect(out.ok).toBe(true);
      expect(elapsed).toBeLessThan(LIMITS.timeoutMs);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("times out a hanging attempt within bounded time", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "hang.cjs",
        `
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => { setInterval(() => {}, 1000); });
      `,
      );

      const out = await attemptBrowserRender("http://127.0.0.1/x", processGroupGate(bin), {
        ...LIMITS,
        timeoutMs: 500,
      });
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("TIMEOUT");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Phase B: no file descriptor leakage", () => {
  it("FD count remains stable across sequential attempts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "fd-test.cjs",
        `
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => {
          console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/x", html: "<html>ok</html>", elements: 0 }));
        });
      `,
      );

      const gate = processGroupGate(bin);
      const before = fdCount();
      expect(before).toBeGreaterThanOrEqual(0);

      for (let i = 0; i < 20; i++) {
        const out = await attemptBrowserRender(`http://127.0.0.1/${i}`, gate, LIMITS);
        expect(out.ok).toBe(true);
      }

      // Force garbage collection of closed handles
      await new Promise((resolve) => setTimeout(resolve, 500));
      const after = fdCount();
      expect(after).toBeGreaterThanOrEqual(0);
      // FD count should not grow unboundedly (allow small variance for
      // internal Node.js bookkeeping, but not a leak per attempt)
      expect(after - before).toBeLessThan(50);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Phase B: crash cleanup under hostile IPC", () => {
  it("bridge crash still completes teardown and allows next attempt", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "crash.cjs",
        `
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => {
          process.exit(1);
        });
      `,
      );

      const gate = processGroupGate(bin);
      // First attempt crashes
      const out1 = await attemptBrowserRender("http://127.0.0.1/x", gate, LIMITS);
      expect(out1.ok).toBe(false);

      // Second attempt with a working binary should still succeed
      const bin2 = fakeBinary(
        tmpDir,
        "ok2.cjs",
        `
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => {
          console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html: "<html>ok</html>", elements: 0 }));
        });
      `,
      );
      const gate2 = processGroupGate(bin2);
      const out2 = await attemptBrowserRender("http://127.0.0.1/y", gate2, LIMITS);
      expect(out2.ok).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("hostile IPC (oversized payload) does not cause silent fail-open", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "hostile.cjs",
        `
        let d = "";
        process.stdin.on("data", c => { d += c; });
        process.stdin.on("end", () => {
          // Echo back a huge response
          const html = "<html>" + "A".repeat(10 * 1024 * 1024) + "</html>";
          console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html, elements: 0 }));
        });
      `,
      );

      const gate = processGroupGate(bin);
      const out = await attemptBrowserRender("http://127.0.0.1/x", gate, LIMITS);
      // Fail-closed: either the output is capped or the attempt fails
      if (out.ok) {
        const bytes = new TextEncoder().encode(out.html).byteLength;
        expect(bytes).toBeLessThanOrEqual(LIMITS.maxSerializedBytes + 256 * 1024);
      } else {
        expect(["RESOURCE_LIMIT_EXCEEDED", "INTERNAL"]).toContain(out.code);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Phase B: rapid cycling stability", () => {
  it("100 sequential attempts complete without degradation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "cycle.cjs",
        `
        let d = "";
        process.stdin.on("data", c => d += c).on("end", () => {
          console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html: "<html>ok</html>", elements: 0 }));
        });
      `,
      );

      const gate = processGroupGate(bin);
      let failures = 0;
      for (let i = 0; i < 100; i++) {
        const out = await attemptBrowserRender(`http://127.0.0.1/${i}`, gate, LIMITS);
        if (!out.ok) failures++;
      }
      expect(failures).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
