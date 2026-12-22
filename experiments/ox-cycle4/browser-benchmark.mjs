// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
// S5 comparative hybrid benchmark (diagnostic only; fixture-only).
//
// Spawns the real Rust bridge per attempt against a localhost fixture server
// (127.0.0.1 allowlisted in the bridge request — fixture mode), polling the
// bridge child's VmHWM while it runs. Runs a fixed mixed workload of 100
// attempts and reports latencies (all-attempt and success-only), peaks, and
// outcome counts. Run untuned and tuned (Dockerfile allocator env) separately:
//   node scripts/browser-benchmark.mjs
//   NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=4 MALLOC_ARENA_MAX=2 node scripts/browser-benchmark.mjs
// The binary path comes from EDGEREADER_BROWSER_BINARY or the default
// apify/browser/target/release/edgereader-browser.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const BINARY =
  process.env.EDGEREADER_BROWSER_BINARY ??
  fileURLToPath(new URL("../apify/browser/target/release/edgereader-browser", import.meta.url));
if (!existsSync(BINARY)) {
  console.error(`bridge binary not found at ${BINARY}`);
  process.exit(2);
}

const HYDRATED_TEXT = "Hydrated marker text injected by script at runtime. ".repeat(30);
function page(script, body = "shell") {
  return `<html><body><main><p>${body}</p><script>${script}</script></main></body></html>`;
}
const routes = new Map([
  ["/hydrated", page(`document.addEventListener("DOMContentLoaded",()=>{const a=document.createElement("article");a.textContent=${JSON.stringify(HYDRATED_TEXT)};document.querySelector("main").appendChild(a);});`)],
  ["/static-low", "<html><body><p>shell only</p></body></html>"],
  ["/unicode", page(`const a=document.createElement("article");a.textContent="日本語テキスト😀é ".repeat(60);document.querySelector("main").appendChild(a);`)],
  ["/large", page(`const a=document.createElement("article");a.textContent="word ".repeat(20000);document.querySelector("main").appendChild(a);`)],
  ["/bigdom", page(`for(let i=0;i<30000;i++){const d=document.createElement("div");d.textContent="x"+i;document.body.appendChild(d);}`)],
  ["/hang", page(`while(true){}`)],
  ["/no-response", null],
  ["/redirect-away", null],
]);
let hits = 0;
const server = createServer((req, res) => {
  hits++;
  const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
  if (path === "/redirect-away") {
    res.writeHead(302, { location: "http://fixture.invalid/escaped" });
    res.end();
    return;
  }
  if (path === "/no-response") {
    return; // never respond: deterministic TIMEOUT at the bridge deadline
  }
  const body = routes.get(path);
  if (body == null) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

function vmHwmOf(pid) {
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
}

function vmRssOf(pid) {
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
}

function attempt(url) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(BINARY, [], { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
    let peak = 0;
    let simultaneousPeak = 0;
    const sampler = setInterval(() => {
      peak = Math.max(peak, vmHwmOf(child.pid));
      // Simultaneous sample: parent (this bench process) current RSS + child.
      simultaneousPeak = Math.max(simultaneousPeak, vmRssOf(process.pid) + vmRssOf(child.pid));
    }, 10);
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", () => {});
    child.on("error", () => {
      clearInterval(sampler);
      resolve({ ms: performance.now() - started, code: "INTERNAL", peakMiB: peak, simultaneousPeakMiB: simultaneousPeak });
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", () => {
      clearTimeout(timer);
      clearInterval(sampler);
      peak = Math.max(peak, vmHwmOf(child.pid));
      let code = "INTERNAL";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8").trim().split("\n").pop());
        code = parsed.status === "ok" ? "ok" : parsed.error?.code ?? "INTERNAL";
      } catch {
        code = "INTERNAL";
      }
      resolve({ ms: performance.now() - started, code, peakMiB: peak, simultaneousPeakMiB: simultaneousPeak });
    });
    child.stdin.write(
      `${JSON.stringify({
        version: 1,
        url,
        timeoutMs: 10_000,
        maxResponseBytes: 1024 * 1024,
        maxSerializedBytes: 1024 * 1024,
        maxDomNodes: 20_000,
        maxDepth: 512,
        allowedHosts: ["127.0.0.1"],
      })}\n`,
    );
    child.stdin.end();
  });
}

// Expected outcomes per 10-attempt cycle: ok ×7 (hydrated×2, static-low,
// unicode×2, large, hang-shell after loop-limit abort), RESOURCE_LIMIT_
// EXCEEDED ×1 (bigdom), NAVIGATION_FAILED ×1 (redirect-away), TIMEOUT ×1
// (no-response). Classification is deterministic by fixture design (S5.1).
const workload = [
  "/hydrated", "/static-low", "/unicode", "/large",
  "/hydrated", "/bigdom", "/redirect-away", "/hang",
  "/no-response", "/unicode",
];
const ATTEMPTS = 100;
const rows = [];
for (let i = 0; i < ATTEMPTS; i++) {
  const path = workload[i % workload.length];
  const r = await attempt(`http://127.0.0.1:${port}${path}`);
  rows.push({ path, ...r });
}
server.closeAllConnections?.();
server.close();

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const q = (xs, p) => (xs.length ? Math.round(xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]) : 0);
const allMs = rows.map((r) => r.ms);
const okMs = rows.filter((r) => r.code === "ok").map((r) => r.ms);
const byCode = {};
for (const r of rows) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
const myPeak = (() => {
  const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"));
  return m ? +(Number(m[1]) / 1024).toFixed(1) : -1;
})();
function readIf(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}
const cgroup = {
  version: existsSync("/sys/fs/cgroup/memory.peak") ? "v2" : null,
  peakBytes: readIf("/sys/fs/cgroup/memory.peak"),
  currentBytes: readIf("/sys/fs/cgroup/memory.current"),
  events: readIf("/sys/fs/cgroup/memory.events"),
  max: readIf("/sys/fs/cgroup/memory.max"),
};
console.log(
  JSON.stringify({
    label: process.env.BENCH_LABEL ?? "run",
    cgroup,
    attempts: rows.length,
    outcomes: byCode,
    bridgePeakMiBMax: Math.max(...rows.map((r) => r.peakMiB)),
    simultaneousPeakMiBMax: Math.max(...rows.map((r) => r.simultaneousPeakMiB ?? 0)),
    nodeParentVmHwmMiB: myPeak,
    latencyAllMs: { p50: q(sorted(allMs), 0.5), p95: q(sorted(allMs), 0.95), p99: q(sorted(allMs), 0.99) },
    latencyOkMs: { n: okMs.length, p50: q(sorted(okMs), 0.5), p95: q(sorted(okMs), 0.95), p99: q(sorted(okMs), 0.99) },
    rows,
  }),
);
