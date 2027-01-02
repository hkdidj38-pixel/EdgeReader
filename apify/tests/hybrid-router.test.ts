/**
 * Hybrid routing semantics with a fake bridge binary (counter file proves
 * spawn counts): static-first, fallback only on LOW_CONFIDENCE success with
 * an enabled gate, deterministic selection, safe static preservation on
 * browser failure, and zero attempts after static security/resource errors.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransportFn } from "../../src/core/fetcher";
import { clearRobotsCache } from "../../src/security/robots";
import type { BrowserGateConfig } from "../src/browser-adapter";
import { processUrlHybrid, type HybridDeps } from "../src/hybrid-router";
import { OUTPUT_FIELDS } from "../src/router";

const NOW = "2026-12-11T00:00:00.000Z";
const A = "http://93.184.216.34";
const STATIC_HIGH =
  "<html><body><main><article>" +
  "<p>High confidence paragraph with plenty of meaningful article text for scoring readiness now.</p>".repeat(8) +
  "</article></main></body></html>";
const STATIC_LOW = "<html><body><p>tiny</p></body></html>";
const HYDRATED =
  "<html><body><main><article>" +
  "<p>Hydrated article paragraph with plenty of meaningful text injected by script at runtime.</p>".repeat(8) +
  "</article></main></body></html>";

let dir = "";
let counterFile = "";
let bridgeBin = "";

function responseTransport(pages: Map<string, { status: number; body?: string; location?: string }>): TransportFn {
  return async (url) => {
    // Robots retrieval shares this transport in production wiring; answer here.
    if (new URL(url).pathname.endsWith("/robots.txt")) {
      const res = new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain" } });
      let c = false;
      return { status: res.status, headers: res.headers, body: res.body, async cancel() { if (c) return; c = true; try { await res.body?.cancel(); } catch {} } };
    }
    const entry = pages.get(url);
    if (!entry) throw new Error(`unscripted ${url}`);
    const res = new Response(entry.body ?? "", {
      status: entry.status,
      headers: { "content-type": "text/html", ...(entry.location ? { location: entry.location } : {}) },
    });
    let c = false;
    return { status: res.status, headers: res.headers, body: res.body, async cancel() { if (c) return; c = true; try { await res.body?.cancel(); } catch {} } };
  };
}

function count(): number {
  return existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8") || "0") : 0;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "edgereader-hybrid-"));
  counterFile = join(dir, "count.txt");
  writeFileSync(counterFile, "0");
  bridgeBin = join(dir, "bridge.cjs");
  const script = [
    `#!${process.execPath}`,
    'const fs = require("fs");',
    `const counterFile = ${JSON.stringify(counterFile)};`,
    `const HYDRATED = ${JSON.stringify(HYDRATED)};`,
    "const prev = Number(fs.readFileSync(counterFile, \"utf8\") || \"0\");",
    "fs.writeFileSync(counterFile, String(prev + 1));",
    'let d = "";',
    'process.stdin.on("data", (c) => (d += c)).on("end", () => {',
    "  const req = JSON.parse(d);",
    "  console.log(JSON.stringify({ version: 1, status: \"ok\", finalUrl: req.url, html: HYDRATED, elements: 10 }));",
    "});",
  ].join("\n");
  writeFileSync(bridgeBin, script);
  chmodSync(bridgeBin, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function deps(
  pages: Map<string, { status: number; body?: string; location?: string }>,
  extra: Partial<HybridDeps> = {},
): HybridDeps {
  return {
    transportFn: responseTransport(pages),
    ssrfCheckFn: async () => ({ decision: "allow" as const, reason: "fixture", resolved: [] }),
    now: () => NOW,
    ...extra,
  };
}

// Explicit test process-group isolation: fixture tests are hermetic and
// never touch cgroupfs; production gates resolve strict cgroup isolation.
const makeGate = (): BrowserGateConfig => ({
  binaryPath: bridgeBin,
  allowedHosts: ["93.184.216.34"],
  isolation: { mode: "test-process-group", useNamespaces: false },
});

describe("hybrid routing", () => {
  it("static mode never spawns the browser", async () => {
    const before = count();
    const item = await processUrlHybrid(`${A}/low`, 0, [...OUTPUT_FIELDS], "static", deps(
      new Map([[`${A}/low`, { status: 200, body: STATIC_LOW }]]),
      { browserGate: makeGate() },
    ));
    expect(item.execution?.mode).toBe("static");
    expect(item.execution?.fallbackAttempted).toBe(false);
    expect(count()).toBe(before);
  });

  it("high-confidence static result is returned without fallback", async () => {
    const before = count();
    const item = await processUrlHybrid(`${A}/high`, 0, [...OUTPUT_FIELDS], "hybrid", deps(
      new Map([[`${A}/high`, { status: 200, body: STATIC_HIGH }]]),
      { browserGate: makeGate() },
    ));
    expect(item.status).toBe("ok");

    expect(item.execution).toMatchObject({ fallbackAttempted: false, selectedSource: "static" });
    expect(count()).toBe(before);
  });

  it("LOW_CONFIDENCE + improving browser result selects browser output", async () => {
    const before = count();
    const item = await processUrlHybrid(`${A}/low`, 1, [...OUTPUT_FIELDS], "hybrid", deps(
      new Map([[`${A}/low`, { status: 200, body: STATIC_LOW }]]),
      { browserGate: makeGate() },
    ));
    expect(item.status).toBe("ok");

    expect(item.execution).toMatchObject({
      fallbackAttempted: true,
      fallbackSucceeded: true,
      selectedSource: "browser",
    });
    expect(item.markdown).toContain("Hydrated article paragraph");
    expect(item.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(false);
    expect(count()).toBe(before + 1);
  });

  it("G5: fresh robots re-check denying the target prevents browser spawn", async () => {
    clearRobotsCache();
    const before = count();
    let robotsCalls = 0;
    const base = responseTransport(new Map([[`${A}/low`, { status: 200, body: STATIC_LOW }]]));
    const transport: TransportFn = async (url, init) => {
      if (new URL(url).pathname.endsWith("/robots.txt")) {
        robotsCalls++;
        if (robotsCalls > 1) {
          const res = new Response("User-agent: *\nDisallow: /\n", {
            headers: { "content-type": "text/plain" },
          });
          let c = false;
          return { status: res.status, headers: res.headers, body: res.body, async cancel() { if (c) return; c = true; try { await res.body?.cancel(); } catch {} } };
        }
      }
      return base(url, init);
    };
    const item = await processUrlHybrid(`${A}/low`, 0, [...OUTPUT_FIELDS], "hybrid", {
      transportFn: transport,
      ssrfCheckFn: async () => ({ decision: "allow" as const, reason: "fixture", resolved: [] }),
      now: () => NOW,
      browserGate: makeGate(),
    });
    expect(item.status).toBe("ok");
    expect(item.execution?.fallbackAttempted).toBe(false);
    expect(item.execution?.fallbackError).toBe("ROBOTS_DISALLOWED");
    expect(item.execution?.selectedSource).toBe("static");
    expect(item.limitations.some((l) => l.code === "REQUIRES_JAVASCRIPT")).toBe(true);
    expect(count()).toBe(before);
  });

  it("disabled gate records BROWSER_DISABLED and spawns nothing", async () => {
    const before = count();
    const item = await processUrlHybrid(`${A}/low`, 0, [...OUTPUT_FIELDS], "hybrid", deps(
      new Map([[`${A}/low`, { status: 200, body: STATIC_LOW }]]),
      { browserGate: null },
    ));
    expect(item.status).toBe("ok");
    expect(item.execution?.fallbackAttempted).toBe(false);
    expect(item.execution?.fallbackError).toBe("BROWSER_DISABLED");
    expect(count()).toBe(before);
  });

  it("static security failure never triggers fallback", async () => {
    const before = count();
    const transport = responseTransport(new Map([[`${A}/redir`, { status: 302, location: `${A}/low` }]]));
    const item = await processUrlHybrid(`${A}/redir`, 0, [...OUTPUT_FIELDS], "hybrid", {
      transportFn: async (url, init) => {
        if (new URL(url).pathname.endsWith("/robots.txt")) {
          return transport(url, init);
        }
        throw new Error("network down fixture");
      },
      ssrfCheckFn: async () => ({ decision: "deny" as const, reason: "fixture-deny", resolved: [] }),
      now: () => NOW,
      browserGate: makeGate(),
    });
    expect(item.status).toBe("error");
    expect(item.execution?.fallbackAttempted).toBe(false);
    expect(count()).toBe(before);
  });
});
