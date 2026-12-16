// OX-1 instrumented split harness (experimental, scratch only).
// Runs the instrumented bridge (stderr OXPROFILE <label> <micros-since-run-entry>)
// against localhost fixtures; reports per-segment medians/p95.
// Usage: EDGEREADER_BROWSER_BINARY=<instrumented bridge> node ox-profile-split.mjs [n]
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const BINARY = process.env.EDGEREADER_BROWSER_BINARY;
if (!BINARY || !existsSync(BINARY)) { console.error("set EDGEREADER_BROWSER_BINARY"); process.exit(2); }
const N = Number(process.argv[2] ?? 25);
const HYDRATED_TEXT = "Hydrated marker text injected by script at runtime. ".repeat(30);
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
  const page = (body) => { res.writeHead(200, { "content-type": "text/html" }); res.end(body); };
  if (path === "/hydrated") return page(`<html><body><main><p>shell</p><script>document.addEventListener("DOMContentLoaded",()=>{const a=document.createElement("article");a.textContent=${JSON.stringify(HYDRATED_TEXT)};document.querySelector("main").appendChild(a);});</script></main></body></html>`);
  if (path === "/bigdom") return page(`<html><body><main><p>shell</p><script>for(let i=0;i<30000;i++){const d=document.createElement("div");d.textContent="x"+i;document.body.appendChild(d);}</script></main></body></html>`);
  if (path === "/large-text") return page(`<html><body><main><p>shell</p><script>const a=document.createElement("article");a.textContent="word ".repeat(20000);document.querySelector("main").appendChild(a);</script></main></body></html>`);
  if (path === "/hang") return page(`<html><body><main><p>hanging</p><script>while(true){}</script></main></body></html>`);
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

function vmHwmOf(pid) {
  try { const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8")); return m ? Number(m[1]) / 1024 : 0; } catch { return 0; }
}
function attempt(url, extra = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(BINARY, [], { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
    let peak = 0; const sampler = setInterval(() => { peak = Math.max(peak, vmHwmOf(child.pid)); }, 5);
    const chunks = []; let stderrText = "";
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => { stderrText += c.toString("utf8"); });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const done = (code) => { clearInterval(sampler); clearTimeout(timer); peak = Math.max(peak, vmHwmOf(child.pid));
      const marks = {}; for (const line of stderrText.split("\n")) { const m = /^OXPROFILE (\S+) (\d+)$/.exec(line.trim()); if (m) marks[m[1]] = Number(m[2]) / 1000; }
      resolve({ e2eMs: performance.now() - started, code, peakMiB: peak, marks }); };
    child.on("error", () => done("INTERNAL"));
    child.on("close", () => { let code = "INTERNAL"; try { const p = JSON.parse(Buffer.concat(chunks).toString("utf8").trim().split("\n").pop()); code = p.status === "ok" ? "ok" : (p.error?.code ?? "INTERNAL"); } catch {} done(code); });
    child.stdin.write(`${JSON.stringify({ version: 1, url, timeoutMs: 10_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024, maxDomNodes: 20_000, maxDepth: 512, allowedHosts: ["127.0.0.1"], ...extra })}\n`);
    child.stdin.end();
  });
}
const LABELS = ["proxy_started", "browser_new", "session_new", "navigated", "snapshot_done", "serialized"];
const scenarios = {
  hydrated: () => attempt(`http://127.0.0.1:${port}/hydrated`),
  "large-text": () => attempt(`http://127.0.0.1:${port}/large-text`),
  bigdom: () => attempt(`http://127.0.0.1:${port}/bigdom`),
  hang: () => attempt(`http://127.0.0.1:${port}/hang`),
  "denied-pinned": () => attempt(`http://127.0.0.1:${port}/hydrated`, { allowedHosts: [], enforcePinned: true }),
};
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const q = (xs, p) => (xs.length ? Math.round(xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]) : null);
const report = { binary: BINARY, nPerScenario: N, method: "marks are ms since bridge run() entry (excl. process spawn+runtime init pre-run); segment = delta between successive marks; spawn_pre_run_ms = e2e - lastMark - postSerializedTail approx via first mark", scenarios: {} };
for (const [name, run] of Object.entries(scenarios)) {
  const rows = []; for (let i = 0; i < N; i++) rows.push(await run());
  const byCode = {}; for (const r of rows) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
  const segs = {};
  const segDefs = [["run_entry_to_proxy_started", null, "proxy_started"], ["proxy_to_browser_new", "proxy_started", "browser_new"], ["browser_to_session", "browser_new", "session_new"], ["session_to_navigated", "session_new", "navigated"], ["navigate_to_snapshot", "navigated", "snapshot_done"], ["snapshot_to_serialized", "snapshot_done", "serialized"]];
  for (const [seg, a, b] of segDefs) {
    const vals = rows.filter((r) => r.marks[b] !== undefined && (a === null || r.marks[a] !== undefined)).map((r) => (a === null ? r.marks[b] : r.marks[b] - r.marks[a]));
    segs[seg] = { n: vals.length, p50Ms: q(sorted(vals), 0.5), p95Ms: q(sorted(vals), 0.95) };
  }
  const lastVals = rows.map((r) => { const ks = LABELS.filter((l) => r.marks[l] !== undefined); return ks.length ? r.marks[ks[ks.length - 1]] : null; }).filter((v) => v !== null);
  report.scenarios[name] = { outcomes: byCode, e2eP50Ms: q(sorted(rows.map((r) => r.e2eMs)), 0.5), e2eP95Ms: q(sorted(rows.map((r) => r.e2eMs)), 0.95), peakMiBMax: Math.round(Math.max(...rows.map((r) => r.peakMiB))), lastMarkP50Ms: q(sorted(lastVals), 0.5), segments: segs };
}
server.closeAllConnections?.(); server.close();
console.log(JSON.stringify(report, null, 1));
