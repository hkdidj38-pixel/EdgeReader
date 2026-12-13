// OX-1 scratch profiling harness (experimental, not production):
// scenario-isolated bridge timings over a localhost fixture server.
// Usage: EDGEREADER_BROWSER_BINARY=<built bridge> node experiments/ox-runtime-profile/profile-timing.mjs [n]
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const BINARY =
  process.env.EDGEREADER_BROWSER_BINARY ??
  fileURLToPath(new URL("../../apify/browser/target/release/edgereader-browser", import.meta.url));
if (!existsSync(BINARY)) {
  console.error(`bridge binary not found at ${BINARY}`);
  process.exit(2);
}
const N = Number(process.argv[2] ?? 25);
const HYDRATED_TEXT = "Hydrated marker text injected by script at runtime. ".repeat(30);

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
  if (path === "/hydrated") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<html><body><main><p>shell</p><script>document.addEventListener("DOMContentLoaded",()=>{const a=document.createElement("article");a.textContent=${JSON.stringify(HYDRATED_TEXT)};document.querySelector("main").appendChild(a);});</script></main></body></html>`,
    );
    return;
  }
  if (path === "/bigdom") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<html><body><main><p>shell</p><script>for(let i=0;i<30000;i++){const d=document.createElement("div");d.textContent="x"+i;document.body.appendChild(d);}</script></main></body></html>`,
    );
    return;
  }
  if (path === "/hang") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><body><main><p>hanging</p><script>while(true){}</script></main></body></html>`);
    return;
  }
  if (path === "/no-response") return; // deterministic bridge TIMEOUT
  res.writeHead(404);
  res.end();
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

function attempt(url, extra = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(BINARY, [], { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
    let peak = 0;
    const sampler = setInterval(() => {
      peak = Math.max(peak, vmHwmOf(child.pid));
    }, 5);
    const chunks = [];
    let stderrText = "";
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => {
      stderrText += c.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("error", () => {
      clearInterval(sampler);
      clearTimeout(timer);
      resolve({ ms: performance.now() - started, code: "INTERNAL", peakMiB: peak, stderrText });
    });
    child.on("close", () => {
      clearInterval(sampler);
      clearTimeout(timer);
      peak = Math.max(peak, vmHwmOf(child.pid));
      let code = "INTERNAL";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8").trim().split("\n").pop());
        code = parsed.status === "ok" ? "ok" : (parsed.error?.code ?? "INTERNAL");
      } catch {
        code = "INTERNAL";
      }
      resolve({ ms: performance.now() - started, code, peakMiB: peak, stderrText });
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
        ...extra,
      })}\n`,
    );
    child.stdin.end();
  });
}

const scenarios = {
  // Startup+init+proxy-deny (pinned tier, loopback denied at proxy dial):
  // approximates process spawn + runtime init cost without navigation.
  "denied-pinned": (i) =>
    attempt(`http://127.0.0.1:${port}/hydrated`, { allowedHosts: [], enforcePinned: true }),
  hydrated: () => attempt(`http://127.0.0.1:${port}/hydrated`),
  bigdom: () => attempt(`http://127.0.0.1:${port}/bigdom`),
  hang: () => attempt(`http://127.0.0.1:${port}/hang`),
  "no-response-timeout": () => attempt(`http://127.0.0.1:${port}/no-response`),
};

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const q = (xs, p) => (xs.length ? Math.round(xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]) : 0);
const report = { binary: BINARY, nPerScenario: N, scenarios: {} };
for (const [name, run] of Object.entries(scenarios)) {
  const rows = [];
  for (let i = 0; i < N; i++) rows.push(await run(i));
  const byCode = {};
  for (const r of rows) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
  const ms = rows.map((r) => r.ms);
  report.scenarios[name] = {
    outcomes: byCode,
    p50Ms: q(sorted(ms), 0.5),
    p95Ms: q(sorted(ms), 0.95),
    maxMs: Math.round(Math.max(...ms)),
    peakMiBMax: Math.round(Math.max(...rows.map((r) => r.peakMiB))),
    sampleStderr: rows.find((r) => r.stderrText)?.stderrText?.slice(0, 500) ?? "",
  };
}
server.closeAllConnections?.();
server.close();
console.log(JSON.stringify(report, null, 1));
