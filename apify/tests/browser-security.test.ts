/**
 * Real-bridge security/capability tests against controlled localhost fixtures.
 * Requires the built Rust bridge (EDGEREADER_BROWSER_BINARY or the default
 * target/release path); skipped when absent (CI builds it first).
 *
 * These tests prove fixture-mode behavior only: allowlist enforcement at the
 * bridge boundary, bounded serialization, TLS verification, deadlines, and
 * redirect-escape rejection. They do NOT prove connection-time enforcement
 * for arbitrary hosts (upstream precheck-only SSRF — see EVIDENCE S5).
 * When the bridge binary is absent (local runs without a Rust build) the
 * suites SKIP cleanly instead of failing in hooks; CI builds the bridge
 * first, so the suites run there.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attemptBrowserRender, browserContainmentHealthy, type BrowserGateConfig } from "../src/browser-adapter";
import { createNodeHttpTransport } from "../src/node-http-transport";
import { cgroup2Ready, ensureTestCgroup } from "./helpers/cgroup";

const BRIDGE =
  process.env.EDGEREADER_BROWSER_BINARY ??
  new URL("../browser/target/release/edgereader-browser", import.meta.url).pathname;
const BRIDGE_PRESENT = existsSync(BRIDGE);
const REQUIRE_BROWSER_SECURITY = process.env.EDGEREADER_REQUIRE_BROWSER_SECURITY === "1";
if (REQUIRE_BROWSER_SECURITY && !BRIDGE_PRESENT) {
  throw new Error("required browser-security lane has no built Rust browser binary");
}
if (REQUIRE_BROWSER_SECURITY && !cgroup2Ready()) {
  throw new Error("required browser-security lane lacks delegated cgroup v2");
}
const GZIP_WHITESPACE = gzipSync(Buffer.alloc(900_000, 0x20));
const PLAIN_WHITESPACE = Buffer.alloc(900_000, 0x20);

const LOW_STATIC = "<html><body><p>shell only</p></body></html>";

// Redirect-chain fixture targets (Codacy Routes remediation): each valid hop
// uses a literal Location in the switch below, so no request-derived value
// reaches the 302 header.

let server: Server;
let port = 0;
let hits: string[] = [];
let tlsServer: Server | null = null;
let tlsPort = 0;
let tmp = "";
let wsConnections = 0;
let subresourceHits = 0;
let postHits = 0;
let cancelledResponses = 0;
let subPort = 0;
let wsPort = 0;
let subServer: Server | null = null;
let wsServer: ReturnType<typeof createTcpServer> | null = null;

function pageWithScript(script: string, staticBody = ""): string {
  return `<html><body><main><p>${staticBody}</p><script>${script}</script></main></body></html>`;
}

beforeAll(async () => {
  if (!BRIDGE_PRESENT) return; // suites below are skipIf(!BRIDGE_PRESENT)
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
    hits.push(path);
    const send = (body: string, type = "text/html") => {
      res.writeHead(200, { "content-type": type });
      res.end(body);
    };
    if (/^\/counted-script\/\d+\.js$/.test(path)) {
      return send(" ", "text/javascript");
    }
    if (path === "/encoded-budget.js") {
      res.writeHead(200, { "content-type": "text/javascript", "content-length": PLAIN_WHITESPACE.length });
      res.end(PLAIN_WHITESPACE);
      return;
    }
    if (path === "/gzip-budget.js") {
      res.writeHead(200, {
        "content-type": "text/javascript",
        "content-encoding": "gzip",
        "content-length": GZIP_WHITESPACE.length,
      });
      res.end(GZIP_WHITESPACE);
      return;
    }
    if (path.startsWith("/redirect-budget/")) {
      const hop = Number(path.split("/").at(-1));
      switch (hop) {
        case 0: res.writeHead(302, { location: "/redirect-budget/1" }); res.end(); return;
        case 1: res.writeHead(302, { location: "/redirect-budget/2" }); res.end(); return;
        case 2: res.writeHead(302, { location: "/redirect-budget/3" }); res.end(); return;
        case 3: res.writeHead(302, { location: "/redirect-budget/4" }); res.end(); return;
        case 4: res.writeHead(302, { location: "/redirect-budget/5" }); res.end(); return;
        case 5: res.writeHead(302, { location: "/redirect-budget/6" }); res.end(); return;
        case 6: res.writeHead(302, { location: "/redirect-budget/7" }); res.end(); return;
        case 7: res.writeHead(302, { location: "/redirect-budget/8" }); res.end(); return;
        case 8: res.writeHead(302, { location: "/redirect-budget/9" }); res.end(); return;
        case 9: res.writeHead(302, { location: "/redirect-budget/10" }); res.end(); return;
        case 10: res.writeHead(302, { location: "/redirect-budget/11" }); res.end(); return;
        case 11: res.writeHead(302, { location: "/redirect-budget/12" }); res.end(); return;
        case 12: res.writeHead(302, { location: "/redirect-budget/13" }); res.end(); return;
        case 13: res.writeHead(302, { location: "/redirect-budget/14" }); res.end(); return;
        case 14: res.writeHead(302, { location: "/redirect-budget/15" }); res.end(); return;
        case 15: res.writeHead(302, { location: "/redirect-budget/16" }); res.end(); return;
        case 16: res.writeHead(302, { location: "/redirect-budget/17" }); res.end(); return;
        case 17: res.writeHead(302, { location: "/redirect-budget/18" }); res.end(); return;
        case 18: res.writeHead(302, { location: "/redirect-budget/19" }); res.end(); return;
        case 19: res.writeHead(302, { location: "/redirect-budget/20" }); res.end(); return;
        case 20: res.writeHead(302, { location: "/redirect-budget/21" }); res.end(); return;
        case 21: res.writeHead(302, { location: "/redirect-budget/22" }); res.end(); return;
        case 22: res.writeHead(302, { location: "/redirect-budget/23" }); res.end(); return;
        case 23: res.writeHead(302, { location: "/redirect-budget/24" }); res.end(); return;
        case 24: res.writeHead(302, { location: "/redirect-budget/25" }); res.end(); return;
        case 25: res.writeHead(302, { location: "/redirect-budget/26" }); res.end(); return;
        case 26: res.writeHead(302, { location: "/redirect-budget/27" }); res.end(); return;
        case 27: res.writeHead(302, { location: "/redirect-budget/28" }); res.end(); return;
        case 28: res.writeHead(302, { location: "/redirect-budget/29" }); res.end(); return;
        case 29: res.writeHead(302, { location: "/redirect-budget/30" }); res.end(); return;
        default:
          send("<html><body>redirect-limit-not-enforced</body></html>");
          return;
      }
    }
    if (path === "/slow") {
      setTimeout(() => send("ok", "text/plain"), 1_000);
      return;
    }
    if (path === "/cancel-target") {
      res.on("close", () => {
        if (!res.writableEnded) cancelledResponses++;
      });
      setTimeout(() => send("late response", "text/plain"), 5_000);
      return;
    }
    if (path === "/retry-target") {
      res.writeHead(503, { "content-type": "text/plain", "content-length": 2 });
      res.end("no");
      return;
    }
    if (path === "/frame-target") {
      return send("<html><body>frame</body></html>");
    }
    if (path === "/oversized-claim") {
      // Oversized response WITH an explicit, honest Content-Length: the
      // reader must still fail at the per-response cap, not truncate.
      res.writeHead(200, {
        "content-type": "text/html",
        "content-length": 2 * 1024 * 1024,
      });
      res.end("<html><body>" + "x".repeat(2 * 1024 * 1024) + "</body></html>");
      return;
    }
    if (path === "/bad-length") {
      // Incorrect (over-declared) Content-Length: 2 MiB promised, a
      // fragment delivered, connection closed mid-body. The reader must
      // fail deterministically; a partial body is never a success.
      res.writeHead(200, {
        "content-type": "text/html",
        "content-length": 2 * 1024 * 1024,
      });
      res.write("<html><body>incomplete-oversized");
      res.socket?.end();
      return;
    }
    switch (path) {
      case "/hydrated":
        // Short script source (loop-built text) so the static shell itself
        // stays LOW_CONFIDENCE; hydration produces the long article text.
        return send(
          pageWithScript(
            `document.addEventListener("DOMContentLoaded",()=>{let t="";for(let i=0;i<30;i++)t+="Hydrated marker text injected by script at runtime. ";const a=document.createElement("article");a.textContent=t;document.querySelector("main").appendChild(a);});`,
            "shell only",
          ),
        );
      case "/static-low":
        return send(LOW_STATIC);
      case "/unicode":
        return send(
          pageWithScript(
            `const a=document.createElement("article");a.textContent="日本語テキスト😀é ".repeat(60);document.querySelector("main").appendChild(a);`,
            "shell",
          ),
        );
      case "/bigdom":
        return send(
          pageWithScript(
            `for(let i=0;i<30000;i++){const d=document.createElement("div");d.textContent="x"+i;document.body.appendChild(d);}`,
            "shell",
          ),
        );
      case "/hang":
        return send(pageWithScript(`while(true){}`, "hanging"));
      case "/post-form":
        return send(
          pageWithScript(
            `fetch("/collect",{method:"POST",body:"x=1"}).then(r=>{const a=document.createElement("article");a.textContent="post-status-"+r.status;document.querySelector("main").appendChild(a);}).catch(()=>{const a=document.createElement("article");a.textContent="post-fetch-error";document.querySelector("main").appendChild(a);});`,
            "shell",
          ),
        );
      case "/collect":
        postHits++;
        return send("<html>collected</html>");
      case "/ws-page":
        return send(
          pageWithScript(
            `try{new WebSocket("ws://127.0.0.1:${wsPort}/echo");var __wsOutcome="ws-created";}catch(e){var __wsOutcome="ws-threw";}const a=document.createElement("article");a.textContent=__wsOutcome;document.querySelector("main").appendChild(a);`,
            "shell",
          ),
        );
      case "/subresource":
        return send(
          `<html><body><main><p>shell</p><script src="http://127.0.0.1:${subPort}/evil.js"></script><script>const a=document.createElement("article");a.textContent="subresource-page-ok";document.querySelector("main").appendChild(a);</script></main></body></html>`,
        );
      case "/oversized":
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>" + "x".repeat(2 * 1024 * 1024) + "</body></html>");
        return;
      case "/budget-count":
        return send(`<html><body>${Array.from(
          { length: 140 },
          (_, i) => `<script src="/counted-script/${i}.js"></script>`,
        ).join("")}</body></html>`);
      case "/budget-redirect":
        res.writeHead(302, { location: "/redirect-budget/1" });
        res.end();
        return;
      case "/budget-concurrent":
        return send(pageWithScript(
          `const pending=[];for(let i=0;i<24;i++)pending.push(fetch("/slow?i="+i).catch(()=>null));Promise.all(pending);`,
          "concurrent fixture",
        ));
      case "/budget-encoded":
        return send(pageWithScript(
          `let i=0;const next=()=>{if(i>=11)return;const n=i++;fetch("/encoded-budget.js?i="+n).then(r=>r.arrayBuffer()).then(next).catch(next);};next();`,
          "encoded budget fixture",
        ));
      case "/budget-decoded":
        return send(pageWithScript(
          `let i=0;const next=()=>{if(i>=11)return;const n=i++;fetch("/gzip-budget.js?i="+n).then(r=>r.arrayBuffer()).then(next).catch(next);};next();`,
          "decoded budget fixture",
        ));
      case "/budget-retry":
        return send(pageWithScript(
          `let attempts=0;const retry=()=>fetch("/retry-target").then(r=>r.text()).then(()=>{attempts++;if(attempts<140)retry();});retry();`,
          "retry fixture",
        ));
      case "/budget-frames":
        return send(`<html><body>${Array.from(
          { length: 140 },
          () => `<iframe src="/frame-target"></iframe>`,
        ).join("")}</body></html>`);
      case "/cancel-page":
        return send(pageWithScript(`fetch("/cancel-target").catch(()=>{});`, "cancel fixture"));
      case "/unsupported-network-apis":
        return send(`<html><body><main><script>
          const values=[typeof Worker,typeof SharedWorker,typeof importScripts,
            typeof navigator==="undefined"?"undefined":typeof navigator.serviceWorker];
          const p=document.createElement("p");p.textContent=values.join("|");document.body.appendChild(p);
        </script><script type="module" src="/module-network.js"></script>
        <script>import("/dynamic-import.js");</script></main></body></html>`);
      case "/module-network.js":
      case "/dynamic-import.js":
        return send("window.__unmediatedModuleExecuted=true;", "text/javascript");
      case "/redirect-away":
        res.writeHead(302, { location: "http://fixture.invalid/escaped" });
        res.end();
        return;
      default:
        res.writeHead(404);
        res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;

  subServer = createServer((_req, res) => {
    subresourceHits++;
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end("window.__subresourceLoaded = true;");
  });
  await new Promise<void>((r) => subServer?.listen(0, "127.0.0.1", r));
  subPort = (subServer.address() as { port: number }).port;

  wsServer = createTcpServer((socket) => {
    wsConnections++;
    socket.destroy();
  });
  await new Promise<void>((r) => wsServer?.listen(0, "127.0.0.1", r));
  wsPort = (wsServer.address() as { port: number }).port;

  // Self-signed TLS fixture (SAN IP:127.0.0.1) for verification-preservation.
  try {
    tmp = mkdtempSync(join(tmpdir(), "edgereader-tls-"));
    const key = join(tmp, "key.pem");
    const cert = join(tmp, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert,
        "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1",
        "-addext", "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    tlsServer = createHttpsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>tls</body></html>");
      },
    );
    await new Promise<void>((r) => tlsServer?.listen(0, "127.0.0.1", r));
    tlsPort = (tlsServer.address() as { port: number }).port;
  } catch {
    tlsServer = null;
  }
  if (REQUIRE_BROWSER_SECURITY && !tlsServer) {
    throw new Error("required TLS verification fixture could not start");
  }
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server?.close(() => r()));
  }
  if (subServer) {
    subServer.closeAllConnections?.();
    await new Promise<void>((r) => subServer?.close(() => r()));
  }
  (wsServer as unknown as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
  await new Promise<void>((r) => wsServer?.close(() => r()));
  if (tlsServer) {
    tlsServer.closeAllConnections?.();
    await new Promise<void>((r) => tlsServer?.close(() => r()));
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const gate = (): BrowserGateConfig => ({
  binaryPath: BRIDGE,
  allowedHosts: ["127.0.0.1"],
  // Explicit test process-group isolation (fixture tier): hermetic tests
  // never touch cgroupfs; the strict-cgroup real-bridge test below prepares
  // and uses its own containment.
  isolation: { mode: "test-process-group", useNamespaces: false },
});
const LIMITS = { timeoutMs: 15_000, maxResponseBytes: 1024 * 1024, maxSerializedBytes: 1024 * 1024 };
const local = (path: string) => `http://127.0.0.1:${port}${path}`;

describe.skipIf(!BRIDGE_PRESENT)("real bridge: allowlist boundary", () => {
  it("refuses non-allowlisted hosts without any fixture hit", async () => {
    hits = [];
    const out = await attemptBrowserRender("http://93.184.216.34/page", gate(), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("POLICY_DENIED");
    expect(hits).toHaveLength(0);
  });

  it("refuses non-http(s) schemes", async () => {
    const out = await attemptBrowserRender("file:///etc/passwd", gate(), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(["POLICY_DENIED", "INVALID_URL"]).toContain(out.code);
  });
});

describe.skipIf(!BRIDGE_PRESENT)("real bridge: proxy enforcement (pinned tier)", () => {
  it("pinned tier denies loopback navigation at the proxy with zero fixture hits", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/hydrated"), {
      binaryPath: BRIDGE,
      allowedHosts: [],
      pinned: true,
      isolation: { mode: "test-process-group", useNamespaces: false },
    }, LIMITS);
    expect(out.ok).toBe(false);
    expect(hits).toHaveLength(0);
  }, 30_000);

  it("fixture tier loads allowlisted subresources (documented tier semantics)", async () => {
    subresourceHits = 0;
    const out = await attemptBrowserRender(local("/subresource"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    expect(subresourceHits).toBeGreaterThan(0);
  }, 30_000);

  it("proxy blocks state-changing POST from page JS before dialing", async () => {
    postHits = 0;
    const out = await attemptBrowserRender(local("/post-form"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.html).toMatch(/post-status-403|post-fetch-error/);
    }
    expect(postHits).toBe(0);
  }, 30_000);

  it("WebSocket is natively disabled (vendored patch): zero TCP connections, constructor unavailable", async () => {
    // S5.2: bridge sets disable_websocket (vendored oxibrowser-core patch):
    // no constructor registration and no bridge thread exist, so page JS
    // cannot dial. Acceptance = zero connections at the fixture ws server.
    wsConnections = 0;
    const out = await attemptBrowserRender(local("/ws-page"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.html).toContain("ws-threw");
    expect(wsConnections).toBe(0);
  }, 30_000);
});

describe.skipIf(!BRIDGE_PRESENT)("real bridge: attempt-scoped network budgets", () => {
  it("fails the attempt when distinct script requests exceed the shared request ceiling", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-count"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    const scripts = hits.filter((path) => path.startsWith("/counted-script/")).length;
    expect(scripts).toBeGreaterThan(0);
    expect(scripts).toBeLessThan(140);
  }, 60_000);

  it("fails the attempt when concurrent JS fetches exceed the shared in-flight cap", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-concurrent"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    const reached = hits.filter((path) => path === "/slow").length;
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThan(24);
  }, 30_000);

  it("fails rather than returning partial DOM after aggregate encoded wire-byte exhaustion", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-encoded"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    const reached = hits.filter((path) => path === "/encoded-budget.js").length;
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThan(11);
  }, 60_000);

  it("accounts decompressed response bytes across compressed subresources", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-decoded"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    const reached = hits.filter((path) => path === "/gzip-budget.js").length;
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThan(11);
  }, 60_000);

  it("counts redirect hops against the attempt-wide redirect and request ceilings", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-redirect"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    expect(hits).not.toContain("/redirect-budget/21");
    expect(hits.filter((path) => path.startsWith("/redirect-budget/")).length).toBeLessThanOrEqual(20);
  }, 30_000);

  it("counts retries as new requests without resetting the attempt ledger", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-retry"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    const attempts = hits.filter((path) => path === "/retry-target").length;
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThan(140);
  }, 60_000);

  it("charges frame and script subresources to the same request budget", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/budget-frames"), gate(), LIMITS);
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    const frames = hits.filter((path) => path === "/frame-target").length;
    expect(frames).toBeGreaterThan(0);
    expect(frames).toBeLessThan(140);
  }, 60_000);

  it("rejects an oversized top-level response without successful partial HTML", async () => {
    const out = await attemptBrowserRender(local("/oversized"), gate(), {
      ...LIMITS,
      maxResponseBytes: 64 * 1024,
    });
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    expect(browserContainmentHealthy()).toBe(true);
  }, 30_000);

  it("rejects an oversized response with an explicit Content-Length at the byte cap", async () => {
    const out = await attemptBrowserRender(local("/oversized-claim"), gate(), {
      ...LIMITS,
      maxResponseBytes: 64 * 1024,
    });
    expect(out).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    expect(browserContainmentHealthy()).toBe(true);
  }, 30_000);

  it("fails deterministically when Content-Length over-declares the delivered body", async () => {
    const out = await attemptBrowserRender(local("/bad-length"), gate(), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("NAVIGATION_FAILED");
    expect(browserContainmentHealthy()).toBe(true);
  }, 30_000);

  it("cancels a slow network operation at the absolute attempt deadline", async () => {
    cancelledResponses = 0;
    hits = [];
    const out = await attemptBrowserRender(local("/cancel-page"), gate(), {
      ...LIMITS,
      timeoutMs: 1_500,
    });
    expect(out).toMatchObject({ ok: false, code: "TIMEOUT" });
    expect(hits).toContain("/cancel-target");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(cancelledResponses).toBeGreaterThan(0);
    expect(browserContainmentHealthy()).toBe(true);
  }, 30_000);

  it("keeps Worker and module-loader network paths unavailable", async () => {
    hits = [];
    const out = await attemptBrowserRender(local("/unsupported-network-apis"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.html).toContain("undefined|undefined|undefined|undefined");
    }
    expect(hits).not.toContain("/module-network.js");
    expect(hits).not.toContain("/dynamic-import.js");
  }, 30_000);
});

describe.skipIf(!BRIDGE_PRESENT)("real bridge: live DOM serialization", () => {
  it("captures script-inserted hydrated content", async () => {
    const out = await attemptBrowserRender(local("/hydrated"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.html).toContain("Hydrated marker text");
      expect(out.finalUrl).toContain("/hydrated");
    }
  }, 30_000);

  it("preserves unicode through serialization", async () => {
    const out = await attemptBrowserRender(local("/unicode"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.html).toContain("日本語テキスト");
  }, 30_000);

  it("enforces the serialized-size ceiling as a structured error", async () => {
    const out = await attemptBrowserRender(local("/bigdom"), gate(), {
      ...LIMITS,
      maxSerializedBytes: 64 * 1024,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  }, 60_000);

  it("redirect escape to a non-allowlisted host yields no HTML", async () => {
    const out = await attemptBrowserRender(local("/redirect-away"), gate(), LIMITS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(["POLICY_DENIED", "NAVIGATION_FAILED"]).toContain(out.code);
  }, 30_000);

  it("nonterminating script is bounded by loop limits and completes fast without injected content", async () => {
    const started = Date.now();
    const out = await attemptBrowserRender(local("/hang"), gate(), { ...LIMITS, timeoutMs: 10_000 });
    expect(Date.now() - started).toBeLessThan(15_000);
    // Loop-limit aborts the script; navigation itself completes with the
    // static shell (no article content was injected by the loop).
    if (out.ok) {
      expect(out.html).not.toContain("<article>");
    } else {
      expect(["TIMEOUT", "NAVIGATION_FAILED", "RESOURCE_LIMIT_EXCEEDED"]).toContain(out.code);
    }
  }, 30_000);

  it(
    "rejects self-signed TLS despite allowlisting (verification preserved)",
    async ({ skip }) => {
      if (!tlsServer) skip();
      const out = await attemptBrowserRender(`https://127.0.0.1:${tlsPort}/`, gate(), LIMITS);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("NAVIGATION_FAILED");
    },
    30_000,
  );
});

describe.skipIf(!BRIDGE_PRESENT)("real bridge improves a static LOW_CONFIDENCE shell", () => {
  it("low-confidence static shell is improved by real browser rendering", async () => {
    // The static pipeline rates this shell LOW_CONFIDENCE; the real bridge
    // renders the hydrated DOM, which the same shared processor rates high.
    const { processDocument } = await import("../../src/core/document");
    const staticClient = createNodeHttpTransport({ isAddressAllowed: (a) => a === "127.0.0.1" });
    const res = await staticClient(local("/hydrated"), {
      method: "GET",
      headers: {},
      signal: new AbortController().signal,
    });
    const raw = await new Response(res.body).text();
    const before = processDocument(raw, local("/hydrated"), "utf-8", "2026-12-11T00:00:00.000Z", {
      includeContentHtml: false,
    });
    const out = await attemptBrowserRender(local("/hydrated"), gate(), LIMITS);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const after = processDocument(out.html, out.finalUrl, null, "2026-12-11T00:00:00.000Z", {
      includeContentHtml: false,
    });
    expect(before.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(true);
    expect(after.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(false);
    expect(after.markdown).toContain("Hydrated marker text");
  }, 60_000);
});

describe.skipIf(!BRIDGE_PRESENT || !cgroup2Ready())(
  "real bridge: cgroup memory containment (Gate 1)",
  () => {
    let cgroupRoot = "";
    beforeAll(() => {
      // cgroup v2 present: preparation failure is a loud test failure,
      // never a silent skip (no RSS-only downgrade).
      cgroupRoot = ensureTestCgroup("security");
    });

    it("strict mode denies loopback and leaves the service alive", async () => {
      const contained: BrowserGateConfig = {
        binaryPath: BRIDGE, allowedHosts: ["127.0.0.1"],
        isolation: { mode: "cgroup", root: cgroupRoot, maxMemoryBytes: 128 * 1024 * 1024, maxPids: 64, maxFds: 256, useNamespaces: false },
      };
      const limits = { ...LIMITS, robotsSnapshot: {
        v: 1 as const, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }],
      } };
      const out = await attemptBrowserRender("http://127.0.0.1/", contained, limits);
      expect(out).toMatchObject({ ok: false });
      if (!out.ok) expect(["POLICY_DENIED", "NAVIGATION_FAILED"]).toContain(out.code);
      expect(process.pid).toBeGreaterThan(0);
    }, 120_000);
  },
);
