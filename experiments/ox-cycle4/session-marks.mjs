// OX-3 session-init marks collector (experimental, scratch only).
// Usage: EDGEREADER_BROWSER_BINARY=<sessionprof bridge> node session-marks.mjs [n]
import { spawn } from "node:child_process";
import { createServer } from "node:http";
const BINARY = process.env.EDGEREADER_BROWSER_BINARY;
const N = Number(process.argv[2] ?? 15);
const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<html><body><main><p>shell</p><script>document.addEventListener("DOMContentLoaded",()=>{const a=document.createElement("article");a.textContent="Hydrated marker text. ".repeat(30);document.querySelector("main").appendChild(a);});</script></main></body></html>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
function attempt() {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(BINARY, [], { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = ""; const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    child.on("close", () => resolve({ e2e: performance.now() - started, stderr, out: Buffer.concat(chunks).toString("utf8").slice(0, 60) }));
    child.stdin.write(`${JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}/hydrated`, timeoutMs: 10000, maxResponseBytes: 1048576, maxSerializedBytes: 1048576, maxDomNodes: 20000, maxDepth: 512, allowedHosts: ["127.0.0.1"] })}\n`);
    child.stdin.end();
  });
}
const rows = [];
for (let i = 0; i < N; i++) rows.push(await attempt());
console.error("SAMPLE_STDERR:", JSON.stringify(rows[0]?.stderr));
server.close();
const labels = {};
for (const r of rows) {
  for (const line of r.stderr.split("\n")) {
    const m = /^OXPROFILE (.+) (\d+)$/.exec(line.trim());
    if (m) (labels[m[1]] ??= []).push(Number(m[2]) / 1000);
  }
}
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const q = (xs, p) => Math.round(xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] * 10) / 10;
console.log(JSON.stringify({
  n: rows.length,
  e2eP50Ms: q(sorted(rows.map((r) => r.e2e)), 0.5),
  marksMs: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, { n: v.length, p50: q(sorted(v), 0.5), p95: q(sorted(v), 0.95) }])),
  sampleOutcomes: rows.map((r) => r.out),
}, null, 1));
