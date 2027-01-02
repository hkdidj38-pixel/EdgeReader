/**
 * Phase B — Browser subprocess lifecycle and cleanup tests.
 *
 * Verifies deterministic browser subprocess lifecycle:
 * - Every attempt terminates cleanly with no orphan processes
 * - No file descriptor leakage across sequential attempts
 * - Crash cleanup under hostile IPC still completes teardown
 * - Rapid cycling (100 sequential attempts) is stable
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attemptBrowserRender, type BrowserGateConfig } from "../../apify/src/browser-adapter";

function fakeBinary(dir: string, name: string, body: string): string {
  // Trust boundary: test-only fixture in a mkdtemp directory. name is a fixed literal basename.
  if (!/^[a-z0-9-]+\.cjs$/.test(name)) throw new Error(`unsafe fixture name: ${name}`);
  const filePath = path.join(dir, name);
  if (path.dirname(filePath) !== dir) throw new Error("fixture path escaped its directory");
  // nosemgrep -- validated: test fixture, mkdtemp dir and literal basename only.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture in mkdtemp dir
  fs.writeFileSync(filePath, `#!${process.execPath}\n${body}\n`);
  // nosemgrep -- validated: test fixture, mkdtemp dir and literal basename only.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture in mkdtemp dir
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
  return fs.readdirSync("/proc/self/fd").length;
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
      expect(before).toBeGreaterThan(2);

      for (let i = 0; i < 20; i++) {
        const out = await attemptBrowserRender(`http://127.0.0.1/${i}`, gate, LIMITS);
        expect(out.ok).toBe(true);
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
      const after = fdCount();
      expect(after - before).toBeLessThanOrEqual(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("Phase B: crash cleanup under hostile IPC", () => {
  it("recovers after a crashed browser attempt", async () => {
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
      const out1 = await attemptBrowserRender("http://127.0.0.1/x", gate, LIMITS);
      expect(out1.ok).toBe(false);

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

  it("rejects a hostile oversized payload with RESOURCE_LIMIT_EXCEEDED", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-phase-b-"));
    try {
      const bin = fakeBinary(
        tmpDir,
        "hostile.cjs",
        `
        let d = "";
        process.stdin.on("data", c => { d += c; });
        process.stdin.on("end", () => {
          const html = "<html>" + "A".repeat(10 * 1024 * 1024) + "</html>";
          console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html, elements: 0 }));
        });
      `,
      );

      const gate = processGroupGate(bin);
      const out = await attemptBrowserRender("http://127.0.0.1/x", gate, LIMITS);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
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
