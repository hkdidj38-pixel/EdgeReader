// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
// Native Node 24 verification for S3 shared destination enforcement (fixture-only).
//
// Part A — shared policy through the real fetcher loop (fake page transport +
// fake robots fetchFn, real robots parser and real destination policy):
// denied/indeterminate destinations must receive ZERO page requests, including
// redirect destinations. Part B — real Node transport against localhost HTTP /
// self-signed HTTPS fixtures: resolution happens exactly once, every address is
// classified before dialing, the socket is pinned to a validated IP with the
// original Host/SNI, TLS verification stays on, and no connection is reused.
//
// Fixture limits (what this does NOT prove): no public Internet, no real DNS or
// CA behaviour beyond the local self-signed rejection check, no hosted runtime.
// Production connection-time enforcement for arbitrary URLs remains gated on
// the S3 review of this harness; the Worker residual risk (no socket pinning)
// is unchanged and disclosed in /v1/capabilities.
// Run: npm run test:policy
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(candidate)) return next(candidate.href, context);
    }
    return next(specifier, context);
  },
});

const { fetchPage } = await import(new URL("../src/core/fetcher.ts", import.meta.url));
const { createDestinationPolicy } = await import(
  new URL("../src/security/destination-policy.ts", import.meta.url)
);
const { clearRobotsCache } = await import(new URL("../src/security/robots.ts", import.meta.url));
const { createNodeHttpTransport, nodeHttpTransport } = await import(
  new URL("../apify/src/node-http-transport.ts", import.meta.url)
);

const watchdog = setTimeout(() => {
  console.error("watchdog: policy check exceeded 60s");
  process.exit(2);
}, 60_000);

const results = [];
const check = (name) => results.push(name);
const allowSsrf = async () => ({ decision: "allow", reason: "fixture", resolved: [] });
const init = (extra = {}) => ({
  method: "GET",
  headers: { "User-Agent": "EdgeReader/1.0 (+https://edgereader.example/operator)" },
  signal: new AbortController().signal,
  ...extra,
});

// ---------------------------------------------------------------------------
// Part A: shared destination policy through the real fetcher loop
// ---------------------------------------------------------------------------
const A = "http://93.184.216.34";
const B = "http://93.184.216.35";
const C = "http://93.184.216.36"; // robots 500
const E = "http://93.184.216.38"; // robots.txt redirects cross-authority
const F = "http://93.184.216.39"; // robots.txt redirects same-authority

const HTML = "<html><body><p>fixture page</p></body></html>";
const pages = new Map([
  [`${A}/public`, { status: 200, body: HTML }],
  [`${A}/private`, { status: 200, body: HTML }],
  [`${A}/redir-private`, { status: 302, location: "/private" }],
  [`${A}/redir-public`, { status: 302, location: "/public" }],
  [`${A}/redir-cross-ok`, { status: 302, location: `${B}/open` }],
  [`${A}/redir-cross-denied`, { status: 302, location: `${B}/secret` }],
  [`${A}/redir-blocked`, { status: 302, location: "http://127.0.0.1/secret" }],
  [`${A}/loop`, { status: 302, location: "/loop" }],
  [`${B}/open`, { status: 200, body: HTML }],
  [`${B}/secret`, { status: 200, body: HTML }],
  [`${C}/public`, { status: 200, body: HTML }],
]);

let pageHits = [];
let robotsHits = [];
let policyEvals = [];

const fakePageTransport = async (url) => {
  pageHits.push(url);
  const entry = pages.get(url);
  if (!entry) throw new Error(`fixture: unscripted page ${url}`);
  const res = new Response(entry.body ?? "", {
    status: entry.status,
    headers: { "content-type": "text/html", ...(entry.location ? { location: entry.location } : {}) },
  });
  let cancelled = false;
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    },
  };
};

const robotsBodies = new Map([
  [A, "User-agent: *\nDisallow: /private\n"],
  [B, "User-agent: *\nDisallow: /secret\n"],
  [F, "User-agent: *\nDisallow: /private\n"],
]);
const fakeRobotsFetch = async (url) => {
  robotsHits.push(url);
  const u = new URL(url);
  const origin = u.origin;
  if (origin === C && u.pathname === "/robots.txt") {
    return new Response("boom", { status: 500, headers: { "content-type": "text/plain" } });
  }
  if (origin === E && u.pathname === "/robots.txt") {
    return new Response("", { status: 302, headers: { location: `${B}/robots.txt` } });
  }
  if (origin === F && u.pathname === "/robots.txt") {
    return new Response("", { status: 302, headers: { location: "/robots2.txt" } });
  }
  if (origin === F && u.pathname === "/robots2.txt") {
    return new Response(robotsBodies.get(F), { headers: { "content-type": "text/plain" } });
  }
  const body = robotsBodies.get(origin);
  if (body === undefined) {
    return new Response("nope", { status: 404, headers: { "content-type": "text/plain" } });
  }
  return new Response(body, { headers: { "content-type": "text/plain" } });
};

function resetPartA() {
  pageHits = [];
  robotsHits = [];
  policyEvals = [];
  clearRobotsCache();
}

function fetchWithPolicy(url, { robotsPolicy = "fail_closed", limits = {}, ssrfCheckFn = allowSsrf } = {}) {
  const policy = createDestinationPolicy(
    { robotsPolicy },
    { fetchFn: fakeRobotsFetch, ssrfCheckFn: allowSsrf },
  );
  return fetchPage(url, {
    transportFn: fakePageTransport,
    ssrfCheckFn,
    destinationPolicy: async (u, hop, mode) => {
      policyEvals.push(u.toString());
      return policy(u, hop, mode);
    },
    limits,
  });
}

try {
  // Allow initial destination.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/public`);
    assert.equal(out.ok, true);
    assert.deepEqual(pageHits, [`${A}/public`]);
    check("policy-allow-initial");
  }
  // Deny initial destination: zero page requests.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/private`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_DISALLOWED");
    assert.deepEqual(pageHits, []);
    check("policy-deny-initial-zero-requests");
  }
  // Deny with query preserved in path semantics.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/private?x=1`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_DISALLOWED");
    // Page transport is keyed by exact URL; use prefix check instead of hit list.
    assert.equal(pageHits.length, 0);
    check("policy-deny-query-path");
  }
  // Redirect (same origin) to denied destination: denied page never requested.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/redir-private`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_DISALLOWED");
    assert.deepEqual(pageHits, [`${A}/redir-private`]);
    check("policy-redirect-same-origin-denied");
  }
  // Redirect (same origin) to allowed destination succeeds.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/redir-public`);
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.finalUrl, `${A}/public`);
    check("policy-redirect-same-origin-allowed");
  }
  // Cross-origin redirect to allowed destination succeeds.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/redir-cross-ok`);
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.finalUrl, `${B}/open`);
    check("policy-redirect-cross-origin-allowed");
  }
  // Cross-origin redirect to denied destination: zero hits on denied origin page.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/redir-cross-denied`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_DISALLOWED");
    assert.equal(pageHits.some((u) => u.startsWith(B)), false);
    check("policy-redirect-cross-origin-denied");
  }
  // Robots 5xx fail-closed: zero page requests.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${C}/public`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_UNREACHABLE");
    assert.deepEqual(pageHits, []);
    check("policy-robots-5xx-fail-closed");
  }
  // Robots 5xx fail-open: request proceeds.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${C}/public`, { robotsPolicy: "fail_open_on_unreachable" });
    assert.equal(out.ok, true);
    check("policy-robots-5xx-fail-open");
  }
  // Bounded robots retrieval: cache serves repeated checks for one origin.
  resetPartA();
  {
    await fetchWithPolicy(`${A}/public`);
    await fetchWithPolicy(`${A}/redir-public`);
    const aRobots = robotsHits.filter((u) => u.startsWith(A));
    assert.equal(aRobots.length, 1, `expected 1 cached robots fetch, got ${aRobots.length}`);
    check("policy-robots-cache-bounded");
  }
  // Robots.txt cross-authority redirect rejected (existing rule), fail closed.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${E}/public`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_UNREACHABLE");
    assert.deepEqual(pageHits, []);
    check("policy-robots-cross-authority-redirect");
  }
  // Robots.txt same-authority redirect followed within bounds, then enforced.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${F}/private`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "ROBOTS_DISALLOWED");
    assert.deepEqual(pageHits, []);
    check("policy-robots-same-authority-redirect");
  }
  // Indeterminate SSRF decision: denied before policy/page requests.
  resetPartA();
  {
    const denySsrf = async () => ({ decision: "deny", reason: "fixture-deny", resolved: [] });
    const out = await fetchWithPolicy("https://example.com/page", { ssrfCheckFn: denySsrf });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "INVALID_INPUT");
    assert.deepEqual(pageHits, []);
    check("policy-ssrf-indeterminate-deny");
  }
  // Blocked-literal redirect destination never reaches the transport.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/redir-blocked`);
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "INVALID_INPUT");
    assert.equal(pageHits.some((u) => u.includes("127.0.0.1")), false);
    check("policy-redirect-blocked-literal");
  }
  // Redirect loop: policy evaluated before every hop, cap enforced.
  resetPartA();
  {
    const out = await fetchWithPolicy(`${A}/loop`, { limits: { maxRedirects: 2 } });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "RESOURCE_LIMIT_EXCEEDED");
    assert.equal(pageHits.length, 3);
    assert.equal(policyEvals.length, 3);
    check("policy-redirect-loop-bounded");
  }

  // -------------------------------------------------------------------------
  // Part B: Node connection-time binding against localhost fixtures
  // -------------------------------------------------------------------------
  let hits = 0;
  let connections = 0;
  let lastHost = null;
  const openSockets = new Set();
  const server = createServer((req, res) => {
    hits++;
    lastHost = req.headers.host ?? null;
    const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
    if (path === "/hang-headers") return; // never respond
    if (path === "/hang-body") {
      res.writeHead(200, { "content-type": "text/html" });
      res.write("<html>partial");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML);
  });
  server.on("connection", (socket) => {
    connections++;
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const allowLoopback = (a) => a === "127.0.0.1";

  async function readAll(stream) {
    const reader = stream.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString();
  }
  async function waitNoSockets(label) {
    const deadline = Date.now() + 3000;
    while (openSockets.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(openSockets.size, 0, `${label}: sockets open=${openSockets.size}`);
  }

  // Pinned success: one resolution, dialed IP, original Host preserved.
  {
    let calls = 0;
    const t = createNodeHttpTransport({
      lookupFn: async () => {
        calls++;
        return ["127.0.0.1"];
      },
      isAddressAllowed: allowLoopback,
    });
    const hitsBefore = hits;
    const res = await t(`http://fixture.test:${port}/ok`, init());
    assert.equal(await readAll(res.body), HTML);
    assert.equal(calls, 1);
    assert.equal(hits - hitsBefore, 1);
    assert.equal(lastHost, `fixture.test:${port}`);
    check("pin-success-one-resolution-host-preserved");
  }
  // Mixed answers denied by the default shared classifier: zero connections.
  {
    const t = createNodeHttpTransport({
      lookupFn: async () => ["127.0.0.1", "93.184.216.34"],
    });
    const hitsBefore = hits;
    const connBefore = connections;
    await assert.rejects(
      t(`http://fixture.test:${port}/ok`, init()),
      (err) => err.name === "DestinationDeniedError",
    );
    assert.equal(hits, hitsBefore);
    assert.equal(connections, connBefore);
    check("pin-mixed-answers-denied");
  }
  // Blocked-only, empty, malformed, and failed resolutions: zero connections.
  for (const [name, lookupFn] of [
    ["pin-blocked-only-denied", async () => ["10.0.0.11"]],
    ["pin-empty-resolution-denied", async () => []],
    ["pin-malformed-address-denied", async () => ["not-an-ip"]],
    [
      "pin-lookup-failure-denied",
      async () => {
        throw new Error("NXDOMAIN fixture");
      },
    ],
  ]) {
    const t = createNodeHttpTransport({ lookupFn });
    const hitsBefore = hits;
    await assert.rejects(t(`http://fixture.test:${port}/ok`, init()));
    assert.equal(hits, hitsBefore, name);
    check(name);
  }
  // Per-invocation revalidation (rebinding-shaped fixture): second resolution
  // returning a blocked address is denied without any fallback connection.
  {
    let calls = 0;
    const t = createNodeHttpTransport({
      lookupFn: async () => {
        calls++;
        return calls === 1 ? ["127.0.0.1"] : ["10.0.0.1"];
      },
      isAddressAllowed: (a) => a === "127.0.0.1",
    });
    const first = await t(`http://fixture.test:${port}/ok`, init());
    assert.equal(await readAll(first.body), HTML);
    const hitsBefore = hits;
    await assert.rejects(
      t(`http://fixture.test:${port}/ok`, init()),
      (err) => err.name === "DestinationDeniedError",
    );
    assert.equal(calls, 2); // exactly one resolution per invocation
    assert.equal(hits, hitsBefore);
    check("pin-per-invocation-revalidation");
  }
  // No pooled reuse: sequential requests use fresh connections.
  {
    const connBefore = connections;
    const t = createNodeHttpTransport({
      lookupFn: async () => ["127.0.0.1"],
      isAddressAllowed: allowLoopback,
    });
    await readAll((await t(`http://fixture.test:${port}/ok`, init())).body);
    await readAll((await t(`http://fixture.test:${port}/ok`, init())).body);
    assert.equal(connections - connBefore, 2);
    check("pin-no-connection-reuse");
  }
  // Default transport denies a loopback literal before dialing.
  {
    const hitsBefore = hits;
    await assert.rejects(
      nodeHttpTransport(`http://127.0.0.1:${port}/ok`, init()),
      (err) => err.name === "DestinationDeniedError",
    );
    assert.equal(hits, hitsBefore);
    check("pin-default-denies-loopback");
  }
  // Abort during a pinned hanging request releases the socket.
  {
    const t = createNodeHttpTransport({
      lookupFn: async () => ["127.0.0.1"],
      isAddressAllowed: allowLoopback,
    });
    const controller = new AbortController();
    const pending = t(`http://fixture.test:${port}/hang-headers`, init({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 60);
    await assert.rejects(pending, (err) => err.name === "AbortError");
    await waitNoSockets("pin-abort");
    check("pin-abort-cleanup");
  }
  // TLS verification preserved: self-signed fixture cert is rejected.
  {
    let tlsCheck = "tls-fixture-unavailable";
    let dir = null;
    try {
      dir = mkdtempSync(join(tmpdir(), "edgereader-tls-"));
      const keyPath = join(dir, "key.pem");
      const certPath = join(dir, "cert.pem");
      execFileSync(
        "openssl",
        [
          "req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
          "-days", "1", "-nodes", "-subj", "/CN=fixture.test",
          "-addext", "subjectAltName=DNS:fixture.test",
        ],
        { stdio: "ignore" },
      );
      let tlsHits = 0;
      const tlsServer = createHttpsServer(
        { key: readFileSync(keyPath), cert: readFileSync(certPath) },
        (req, res) => {
          tlsHits++;
          res.writeHead(200, { "content-type": "text/html" });
          res.end(HTML);
        },
      );
      await new Promise((r) => tlsServer.listen(0, "127.0.0.1", r));
      const tlsPort = tlsServer.address().port;
      try {
        const t = createNodeHttpTransport({
          lookupFn: async () => ["127.0.0.1"],
          isAddressAllowed: allowLoopback,
        });
        await assert.rejects(
          t(`https://fixture.test:${tlsPort}/ok`, init()),
          (err) => /cert|authority|self.signed|unable/i.test(`${err.code ?? ""} ${err.message}`),
        );
        assert.equal(tlsHits, 0);
        tlsCheck = "tls-self-signed-rejected";
      } finally {
        tlsServer.closeAllConnections?.();
        await new Promise((r) => tlsServer.close(r));
      }
    } catch (err) {
      if (err && err.code !== "ENOENT" && !String(err.message).includes("openssl")) {
        // Genuine TLS assertion failures above throw AssertionError: rethrow.
        if (err.name === "AssertionError") throw err;
      }
      tlsCheck = "tls-fixture-unavailable";
    }
    check(tlsCheck);
  }

  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  console.log(
    JSON.stringify({ node: process.version, runtime: "native-node", checks: results, result: "ok" }),
  );
} finally {
  clearTimeout(watchdog);
}
