// OX cycle-4 adversarial fixtures (experimental, localhost only).
// Usage: EDGEREADER_BROWSER_BINARY=<bridge> node adversarial.mjs [label]
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const BINARY = process.env.EDGEREADER_BROWSER_BINARY;
if (!BINARY || !existsSync(BINARY)) { console.error("set EDGEREADER_BROWSER_BINARY"); process.exit(2); }
const LABEL = process.argv[2] ?? "run";

const BIG_MARKUP = `<html><body>${"<div><p>markup node text</p></div>".repeat(30000)}</body></html>`;
const page = (script) => `<html><body><main><p>shell</p><script>${script}</script></main></body></html>`;
const routes = new Map([
  ["/heap-repeat", page(`const s = "A".repeat(200000000); const a = document.createElement("article"); a.textContent = s.slice(0, 1000); document.querySelector("main").appendChild(a);`)],
  ["/heap-loop", page(`const arr = []; for (let i = 0; i < 200000; i++) arr.push(new Array(1000).fill(i)); const a = document.createElement("article"); a.textContent = "len:" + arr.length; document.querySelector("main").appendChild(a);`)],
  ["/churn", page(`for (let i = 0; i < 200000; i++) { const d = document.createElement("div"); d.textContent = "x" + i; document.body.appendChild(d); d.remove(); } const a = document.createElement("article"); a.textContent = "churn done"; document.body.appendChild(a);`)],
  ["/deep-nest", page(`let el = document.body; for (let i = 0; i < 5000; i++) { const d = document.createElement("div"); el.appendChild(d); el = d; }`)],
  ["/iframe-storm", `<html><body>${Array.from({ length: 40 }, (_, i) => `<iframe srcdoc="<html><body><p>frame ${i}</p></body></html>"></iframe>`).join("")}</body></html>`],
  ["/big-markup", BIG_MARKUP],
  ["/attr-bomb", page(`const d = document.createElement("div"); for (let i = 0; i < 2000; i++) d.setAttribute("data-x-" + i, "v".repeat(1000)); document.body.appendChild(d);`)],
]);
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
  const body = routes.get(path);
  if (body == null) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

function vmHwmOf(pid) {
  try { const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8")); return m ? Number(m[1]) / 1024 : 0; } catch { return 0; }
}
function attempt(path) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(BINARY, [], { env: { PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, vmHwmOf(child.pid)); }, 5);
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", () => {});
    const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
    const done = (code, extra = {}) => { clearInterval(sampler); clearTimeout(timer); peak = Math.max(peak, vmHwmOf(child.pid)); resolve({ path, ms: Math.round(performance.now() - started), code, peakMiB: Math.round(peak), ...extra }); };
    child.on("error", () => done("INTERNAL"));
    child.on("close", (signal) => {
      let code = signal ? `SIGNAL_${signal}` : "INTERNAL";
      let elements = null;
      try { const p = JSON.parse(Buffer.concat(chunks).toString("utf8").trim().split("\n").pop()); code = p.status === "ok" ? "ok" : (p.error?.code ?? "INTERNAL"); elements = p.elements ?? null; } catch {}
      done(code, { elements });
    });
    child.stdin.write(`${JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}${path}`, timeoutMs: 10_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024, maxDomNodes: 20_000, maxDepth: 512, allowedHosts: ["127.0.0.1"] })}\n`);
    child.stdin.end();
  });
}
const rows = [];
for (const p of routes.keys()) rows.push(await attempt(p));
server.closeAllConnections?.(); server.close();
console.log(JSON.stringify({ label: LABEL, binary: BINARY, rows }, null, 1));
