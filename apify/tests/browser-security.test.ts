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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attemptBrowserRender, type BrowserGateConfig } from "../src/browser-adapter";
import { createNodeHttpTransport } from "../src/node-http-transport";
import { cgroup2Ready, ensureTestCgroup } from "./helpers/cgroup";

const BRIDGE =
  process.env.EDGEREADER_BROWSER_BINARY ??
  new URL("../browser/target/release/edgereader-browser", import.meta.url).pathname;
const BRIDGE_PRESENT = existsSync(BRIDGE);

const LOW_STATIC = "<html><body><p>shell only</p></body></html>";

let server: Server;
let port = 0;
let hits: string[] = [];
let tlsServer: Server | null = null;
let tlsPort = 0;
let tmp = "";
let wsConnections = 0;
let subresourceHits = 0;
let postHits = 0;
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
  // Explicit experimental RSS-only isolation (fixture tier): hermetic tests
  // never touch cgroupfs; the strict-cgroup real-bridge test below prepares
  // and uses its own containment.
  isolation: { mode: "experimental-rss-only" },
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
      isolation: { mode: "experimental-rss-only" },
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

    it("memory.max OOM-kills the real bridge; the service keeps serving", async () => {
      const MiB = 1024 * 1024;
      const contained: BrowserGateConfig = {
        binaryPath: BRIDGE,
        allowedHosts: ["127.0.0.1"],
        isolation: { mode: "cgroup", root: cgroupRoot, maxMemoryBytes: 256 * MiB },
      };
      // The Rust engine's working set for this fixture is small (24 MiB
      // and even 8 MiB succeeded in CI), so probe downward until the limit
      // is guaranteed below it: whichever path the OOM lands on — charged
      // at attach or during render — it must surface as the structured
      // RESOURCE_LIMIT_EXCEEDED, never as a pass and never as
      // ISOLATION_UNAVAILABLE (the cgroup itself is fine).
      let limitMib = 16;
      let out = await attemptBrowserRender(
        local("/hydrated"),
        { ...contained, isolation: { mode: "cgroup", root: cgroupRoot, maxMemoryBytes: limitMib * MiB } },
        LIMITS,
      );
      while (out.ok && limitMib > 1) {
        limitMib = Math.floor(limitMib / 2);
        out = await attemptBrowserRender(
          local("/hydrated"),
          { ...contained, isolation: { mode: "cgroup", root: cgroupRoot, maxMemoryBytes: limitMib * MiB } },
          LIMITS,
        );
      }
      expect(out.ok, `bridge never OOMed even at ${limitMib} MiB`).toBe(false);
      if (!out.ok) expect(out.code).toBe("RESOURCE_LIMIT_EXCEEDED");
      // The Node service survived the browser OOM and keeps serving attempts
      // under a normal containment limit.
      const after = await attemptBrowserRender(local("/hydrated"), contained, LIMITS);
      expect(after.ok).toBe(true);
    }, 120_000);
  },
);
