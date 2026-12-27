/**
 * Shared browser escalation (browser-fallback.ts) — the implementation
 * behind BOTH the batch router and the REST/MCP openUrl fallback:
 * deterministic selection, robots fail-closed re-check, static
 * preservation with REQUIRES_JAVASCRIPT, includeContentHtml for the REST
 * extract contract, and gate-disabled -> null (static unchanged).
 * Uses a fake bridge binary (counter proves spawn counts); hermetic
 * test process-group isolation. These fixtures never touch cgroupfs.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TransportFn } from "../../src/core/fetcher";
import { clearRobotsCache } from "../../src/security/robots";
import type { BrowserGateConfig } from "../src/browser-adapter";
import { buildRobotsSnapshot, createBrowserFallback, escalateToBrowser } from "../src/browser-fallback";
import type { HybridDeps } from "../src/hybrid-router";

const NOW = "2026-12-11T00:00:00.000Z";
const A = "http://93.184.216.34";
const STATIC_LOW = "<html><body><p>tiny</p></body></html>";
const HYDRATED =
  "<html><body><main><article>" +
  "<p>Hydrated article paragraph with plenty of meaningful text injected by script at runtime.</p>".repeat(8) +
  "</article></main></body></html>";

let dir = "";
let counterFile = "";
let bridgeBin = "";
let brokenBin = "";

function responseTransport(
  pages: Map<string, { status: number; body?: string; location?: string }>,
  robots = "User-agent: *\nAllow: /\n",
): TransportFn {
  return async (url) => {
    if (new URL(url).pathname.endsWith("/robots.txt")) {
      const res = new Response(robots, { headers: { "content-type": "text/plain" } });
      let c = false;
      return {
        status: res.status,
        headers: res.headers,
        body: res.body,
        async cancel() {
          if (c) return;
          c = true;
          try {
            await res.body?.cancel();
          } catch {
            /* already closed */
          }
        },
      };
    }
    const entry = pages.get(url);
    if (!entry) throw new Error(`unscripted ${url}`);
    const res = new Response(entry.body ?? "", {
      status: entry.status,
      headers: { "content-type": "text/html", ...(entry.location ? { location: entry.location } : {}) },
    });
    let c = false;
    return {
      status: res.status,
      headers: res.headers,
      body: res.body,
      async cancel() {
        if (c) return;
        c = true;
        try {
          await res.body?.cancel();
        } catch {
          /* already closed */
        }
      },
    };
  };
}

function count(): number {
  return existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8") || "0") : 0;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "edgereader-fallback-"));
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
    "let d = \"\";",
    "process.stdin.on(\"data\", (c) => (d += c)).on(\"end\", () => {",
    "  const req = JSON.parse(d);",
    "  console.log(JSON.stringify({ version: 1, status: \"ok\", finalUrl: req.url, html: HYDRATED, elements: 10 }));",
    "});",
  ].join("\n");
  writeFileSync(bridgeBin, script);
  chmodSync(bridgeBin, 0o755);

  // Bridge that emits unparseable output -> INTERNAL failure path.
  brokenBin = join(dir, "broken.cjs");
  writeFileSync(
    brokenBin,
    [`#!${process.execPath}`, "process.stdin.resume();", "process.stdin.on(\"end\", () => {", "  console.log(\"not-json\");", "});"].join("\n"),
  );
  chmodSync(brokenBin, 0o755);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Robots decisions are cached by origin: reset so allow/deny transports
// cannot leak across tests.
beforeEach(() => clearRobotsCache());

function gate(binaryPath = bridgeBin): BrowserGateConfig {
  return {
    binaryPath,
    allowedHosts: ["93.184.216.34"],
    isolation: { mode: "test-process-group", useNamespaces: false },
  };
}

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

const lowPage = (): Map<string, { status: number; body?: string }> =>
  new Map([[`${A}/low`, { status: 200, body: STATIC_LOW }]]);

describe("robots snapshot byte limits", () => {
  it("rejects non-ASCII rules over the UTF-8 byte limit", async () => {
    const rules = Array.from({ length: 20 }, (_, i) => `Disallow: /${"é".repeat(800)}${i}\n`).join("");
    const transportFn = responseTransport(lowPage(), "User-agent: *\n" + rules);
    expect(await buildRobotsSnapshot(`${A}/low`, gate(), deps(lowPage(), { transportFn }))).toBeNull();
  });
  it("accepts a bounded non-ASCII snapshot", async () => {
    const transportFn = responseTransport(lowPage(), "User-agent: *\nDisallow: /" + "é".repeat(100) + "\n");
    expect(await buildRobotsSnapshot(`${A}/low`, gate(), deps(lowPage(), { transportFn })))
      .toMatchObject({ v: 1, origins: [{ disallow: ["/" + "é".repeat(100)] }] });
  });
});

describe("createBrowserFallback (REST/MCP openUrl contract)", () => {
  it("returns null when the gate is missing or has no destinations", async () => {
    const before = count();
    const fb = createBrowserFallback({ browserGate: null });
    expect(
      await fb({ url: `${A}/low`, staticOutputs: stubOutputs(), staticFinalUrl: `${A}/low` }),
    ).toBeNull();
    const noDest = createBrowserFallback({
      browserGate: { binaryPath: bridgeBin, allowedHosts: [], isolation: { mode: "test-process-group", useNamespaces: false } },
    });
    expect(
      await noDest({ url: `${A}/low`, staticOutputs: stubOutputs(), staticFinalUrl: `${A}/low` }),
    ).toBeNull();
    expect(count()).toBe(before);
  });

  it("returns improved outputs WITH contentHtml (REST extract contract)", async () => {
    const before = count();
    const fb = createBrowserFallback(deps(lowPage(), { browserGate: gate() }));
    const result = await fb({
      url: `${A}/low`,
      staticOutputs: stubOutputs(),
      staticFinalUrl: `${A}/low`,
    });
    expect(result).not.toBeNull();
    expect(result?.finalUrl).toBe(`${A}/low`);
    expect(result?.outputs.markdown).toContain("Hydrated article paragraph");
    expect(result?.outputs.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(false);
    expect(result?.outputs.contentHtml.length).toBeGreaterThan(0);
    expect(count()).toBe(before + 1);
  });

  it("robots denial on the fresh re-check preserves static + REQUIRES_JAVASCRIPT, no spawn", async () => {
    const before = count();
    const deny = responseTransport(lowPage(), "User-agent: *\nDisallow: /\n");
    const fb = createBrowserFallback(deps(lowPage(), { browserGate: gate(), transportFn: deny }));
    const result = await fb({
      url: `${A}/low`,
      staticOutputs: stubOutputs(),
      staticFinalUrl: `${A}/low`,
    });
    expect(result).not.toBeNull();
    expect(result?.outputs.markdown).toContain("tiny");
    expect(
      result?.outputs.limitations.some((l) => l.code === "REQUIRES_JAVASCRIPT"),
    ).toBe(true);
    expect(count()).toBe(before);
  });

  it("a failing bridge preserves static + REQUIRES_JAVASCRIPT", async () => {
    const fb = createBrowserFallback(deps(lowPage(), { browserGate: gate(brokenBin) }));
    const result = await fb({
      url: `${A}/low`,
      staticOutputs: stubOutputs(),
      staticFinalUrl: `${A}/low`,
    });
    expect(
      result?.outputs.limitations.some((l) => l.code === "REQUIRES_JAVASCRIPT"),
    ).toBe(true);
    expect(result?.outputs.markdown).toContain("tiny");
  });

  it("a non-improving browser result preserves static + REQUIRES_JAVASCRIPT", async () => {
    // Bridge that echoes the same low-confidence page back.
    const echoBin = join(dir, "echo.cjs");
    writeFileSync(
      echoBin,
      [
        `#!${process.execPath}`,
        `const LOW = ${JSON.stringify(STATIC_LOW)};`,
        "let d = \"\";",
        "process.stdin.on(\"data\", (c) => (d += c)).on(\"end\", () => {",
        "  const req = JSON.parse(d);",
        "  console.log(JSON.stringify({ version: 1, status: \"ok\", finalUrl: req.url, html: LOW, elements: 3 }));",
        "});",
      ].join("\n"),
    );
    chmodSync(echoBin, 0o755);
    const fb = createBrowserFallback(deps(lowPage(), { browserGate: gate(echoBin) }));
    const result = await fb({
      url: `${A}/low`,
      staticOutputs: stubOutputs(),
      staticFinalUrl: `${A}/low`,
    });
    expect(
      result?.outputs.limitations.some((l) => l.code === "REQUIRES_JAVASCRIPT"),
    ).toBe(true);
    expect(result?.outputs.markdown).toContain("tiny");
  });
});

describe("escalateToBrowser outcome contract", () => {
  it("reports attempted=false for pre-attempt fail-closed paths", async () => {
    const before = count();
    const deny = responseTransport(lowPage(), "User-agent: *\nDisallow: /\n");
    const out = await escalateToBrowser(`${A}/low`, gate(), deps(lowPage(), { transportFn: deny }));
    expect(out).toEqual({ improved: false, error: "ROBOTS_DISALLOWED", attempted: false });
    expect(count()).toBe(before);
  });

  it("reports attempted=true once the bridge ran (failure)", async () => {
    const out = await escalateToBrowser(`${A}/low`, gate(brokenBin), deps(lowPage()));
    expect(out.improved).toBe(false);
    if (!out.improved) {
      expect(out.attempted).toBe(true);
      expect(out.error).toBe("INTERNAL");
    }
  });

  it("reports improved with browser outputs on success", async () => {
    const out = await escalateToBrowser(`${A}/low`, gate(), deps(lowPage()), {
      includeContentHtml: true,
    });
    expect(out.improved).toBe(true);
    if (out.improved) {
      expect(out.outputs.markdown).toContain("Hydrated article paragraph");
      expect(out.outputs.contentHtml.length).toBeGreaterThan(0);
    }
  });
});

/** Minimal LOW_CONFIDENCE static outputs standing in for the static pass. */
function stubOutputs() {
  return {
    markdown: "tiny",
    metadata: {
      trust_level: "untrusted",
      source_url: `${A}/low`,
      encoding_used: "utf-8",
    },
    actions: [],
    limitations: [
      { code: "LOW_CONFIDENCE", message: "Static extraction confidence is low." },
    ],
    truncated: false,
    contentHtml: "<p>tiny</p>",
  } as import("../../src/core/document").DocumentOutputs;
}
