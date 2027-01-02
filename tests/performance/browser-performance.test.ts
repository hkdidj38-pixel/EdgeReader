/**
 * Phase B — Browser performance profiling tests.
 *
 * Measures reproducible performance metrics for the browser bridge using
 * fake Node.js binaries (speaking the bridge protocol). Real Rust bridge
 * binary measurements are captured in CI (Static Apify Actor lane).
 *
 * Metrics:
 *   - Cold-start latency
 *   - Warm-start latency (p50/p95/p99)
 *   - Throughput (attempts/second)
 *   - Timeout frequency (mixed normal/hostile)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { attemptBrowserRender, type BrowserGateConfig } from "../../apify/src/browser-adapter";

const ITERATIONS = 50;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "edgereader-perf-"));

const LIMITS = {
  timeoutMs: 5_000,
  maxResponseBytes: 4 * 1024 * 1024,
  maxSerializedBytes: 4 * 1024 * 1024,
  robotsSnapshot: { v: 1 as 1, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }] },
};

function fakeBinary(name: string, body: string): string {
  // Trust boundary: test-only fixture. name is a fixed literal basename.
  if (!/^[a-z0-9-]+\.cjs$/.test(name)) throw new Error(`unsafe fixture name: ${name}`);
  const filePath = path.join(TMP_DIR, name);
  // nosemgrep -- validated: test fixture, mkdtemp dir and literal basename only.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture in mkdtemp dir
  fs.writeFileSync(filePath, `#!${process.execPath}\n${body}\n`);
  // nosemgrep -- validated: test fixture, mkdtemp dir and literal basename only.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- test fixture in mkdtemp dir
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

const OK_BINARY = fakeBinary(
  "ok.cjs",
  `
  let d = "";
  process.stdin.on("data", c => d += c).on("end", () => {
    console.log(JSON.stringify({ version: 1, status: "ok", finalUrl: "http://127.0.0.1/", html: "<html>ok</html>", elements: 0 }));
  });
`,
);

const HANG_BINARY = fakeBinary(
  "hang.cjs",
  `
  let d = "";
  process.stdin.on("data", c => d += c).on("end", () => { setInterval(() => {}, 10000); });
`,
);

function gate(binaryPath: string): BrowserGateConfig {
  return {
    binaryPath,
    allowedHosts: ["127.0.0.1"],
    isolation: { mode: "test-process-group", useNamespaces: false },
  };
}

async function render(
  url: string,
  binary: string,
  limits = LIMITS,
): Promise<{ ok: boolean; code?: string; elapsedMs: number }> {
  const start = process.hrtime.bigint();
  const out = await attemptBrowserRender(url, gate(binary), limits);
  const elapsed = Number(process.hrtime.bigint() - start) / 1_000_000;
  const result: { ok: boolean; code?: string; elapsedMs: number } = {
    ok: out.ok,
    elapsedMs: elapsed,
  };
  if (!out.ok && out.code) result.code = out.code;
  return result;
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  const safeIdx = Math.max(0, Math.min(idx, sorted.length - 1));
  const val = sorted[safeIdx];
  if (val === undefined) throw new Error("percentile index out of bounds");
  return val;
}

describe("Phase B: performance profiling", () => {
  it("measures warm-start latency and computes p50/p95/p99", async () => {
    const warmLatencies: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const r = await render(`http://127.0.0.1/warm-${i}`, OK_BINARY);
      expect(r.ok).toBe(true);
      warmLatencies.push(r.elapsedMs);
    }

    warmLatencies.sort((a, b) => a - b);
    const p50 = percentile(warmLatencies, 50);
    const p95 = percentile(warmLatencies, 95);
    const p99 = percentile(warmLatencies, 99);
    const avg = warmLatencies.reduce((a, b) => a + b, 0) / warmLatencies.length;
    const max = warmLatencies[warmLatencies.length - 1]!;

    console.log(
      `Warm-start (${ITERATIONS} samples): avg=${avg.toFixed(1)}ms p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms max=${max.toFixed(1)}ms`,
    );

    // All latencies must be below the timeout
    expect(max).toBeLessThan(LIMITS.timeoutMs);
  }, 60_000);

  it("measures throughput", async () => {
    const start = process.hrtime.bigint();
    let successCount = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      const r = await render(`http://127.0.0.1/throughput-${i}`, OK_BINARY);
      if (r.ok) successCount++;
    }
    const elapsedSec = Number(process.hrtime.bigint() - start) / 1_000_000_000;
    const throughput = successCount / elapsedSec;

    console.log(
      `Throughput: ${successCount}/${ITERATIONS} successful in ${elapsedSec.toFixed(2)}s (${throughput.toFixed(2)} attempts/second)`,
    );

    expect(successCount).toBeGreaterThan(0);
    expect(throughput).toBeGreaterThan(0);
  }, 60_000);

  it("measures timeout frequency for mixed normal/hostile workloads", async () => {
    const mixedIterations = 100;
    let timeoutCount = 0;
    let successCount = 0;
    for (let i = 0; i < mixedIterations; i++) {
      const binary = i % 10 === 0 ? HANG_BINARY : OK_BINARY;
      const r = await render(`http://127.0.0.1/mixed-${i}`, binary, { ...LIMITS, timeoutMs: 500 });
      if (r.ok) successCount++;
      else if (r.code === "TIMEOUT") timeoutCount++;
    }

    const timeoutFreq = (timeoutCount / mixedIterations) * 100;
    console.log(`Timeouts: ${timeoutCount}/${mixedIterations} (${timeoutFreq.toFixed(1)}%)`);
    console.log(`Successes: ${successCount}/${mixedIterations}`);

    // Verify the system handles mixed workloads without crashing
    expect(timeoutCount + successCount).toBe(mixedIterations);
  }, 120_000);

  afterAll(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });
});
