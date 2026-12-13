// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
// Native Node 24 verification for the S2 raw HTTP transport (fixture-only).
//
// Two levels, both against a controlled localhost server (no external network):
//  1. Direct TransportFn: raw encoded bytes pass through undecompressed exactly
//     once per request, headers normalized/filtered, redirect not followed,
//     abort/timeout/cancel tear the socket down.
//  2. Shared fetcher pipeline (fetchPage + node decoder + byte caps) driven
//     through a dialer wrapper: the canonical public-IP URL is rewritten by this
//     test harness to the localhost fixture server. The rewrite is fixture
//     dialing only — production connection-time enforcement is S3, and this
//     adapter must not be routed to arbitrary external URLs before then.
// Run: npm run test:transport
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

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
const { webBodyDecoder } = await import(new URL("../src/core/body-codec.ts", import.meta.url));
const { createNodeBodyDecoder, createNodeHttpTransport, nodeHttpTransport } = await import(
  new URL("../apify/src/node-http-transport.ts", import.meta.url)
);

const watchdog = setTimeout(() => {
  console.error("watchdog: transport check exceeded 60s");
  process.exit(2);
}, 60_000);

const PAYLOAD =
  "<html><head><title>Fixture</title></head><body><p>Static fixture paragraph with enough text for compression checks 1234567890.</p></body></html>";
const payloadBytes = new TextEncoder().encode(PAYLOAD);
const gz = gzipSync(payloadBytes);
const df = deflateSync(payloadBytes);
const br = brotliCompressSync(payloadBytes);

const hits = new Map();
const routes = new Map();
let lastRequestHeaders = null;
const openSockets = new Set();

function route(path, handler) {
  routes.set(path, handler);
}
function sendEncoded(res, body, encoding) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    ...(encoding ? { "content-encoding": encoding } : {}),
    "content-length": String(body.length),
  });
  res.end(body);
}
route("/identity", (req, res) => sendEncoded(res, payloadBytes, null));
route("/gzip", (req, res) => sendEncoded(res, gz, "gzip"));
route("/deflate", (req, res) => sendEncoded(res, df, "deflate"));
route("/brotli", (req, res) => sendEncoded(res, br, "br"));
route("/corrupt", (req, res) =>
  sendEncoded(res, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4, 5, 6, 7, 8]), "gzip"),
);
route("/bad-encoding", (req, res) => sendEncoded(res, payloadBytes, "zstd"));
route("/pdf", (req, res) => {
  res.writeHead(200, { "content-type": "application/pdf" });
  res.end("%PDF-1.4 fixture");
});
route("/redirect", (req, res) => {
  res.writeHead(302, { location: "/identity" });
  res.end();
});
route("/loop", (req, res) => {
  res.writeHead(302, { location: "/loop" });
  res.end();
});
const UNICODE_HTML = "<html><body><p>café 😀 日本語テキスト</p></body></html>";
route("/unicode-split", (req, res) => {
  const buf = Buffer.from(UNICODE_HTML, "utf8");
  const emojiAt = buf.indexOf(Buffer.from("😀", "utf8"));
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.write(buf.subarray(0, emojiAt + 2)); // split inside the 4-byte emoji
  res.write(buf.subarray(emojiAt + 2));
  res.end();
});
route("/hang", (req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.write("<html><body>partial");
  // Intentionally never ends; client abort/timeout must tear this down.
});
route("/hang-headers", () => {
  // Intentionally never responds; transport timeout/abort must fire pre-response.
});
route("/abort-mid", (req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.write("<html><body>partial");
  setTimeout(() => {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  }, 30);
});

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
  hits.set(path, (hits.get(path) ?? 0) + 1);
  lastRequestHeaders = req.headers;
  const handler = routes.get(path);
  if (!handler) {
    res.writeHead(404);
    res.end();
    return;
  }
  handler(req, res);
});
server.on("connection", (socket) => {
  openSockets.add(socket);
  socket.on("close", () => openSockets.delete(socket));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const localBase = `http://127.0.0.1:${port}`;

const results = [];
function check(name) {
  results.push(name);
}
async function waitNoSockets(label) {
  const deadline = Date.now() + 3000;
  while (openSockets.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(openSockets.size, 0, `${label}: sockets not released (open=${openSockets.size})`);
}
async function readAll(stream) {
  const reader = stream.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// S3 note: the default transport now denies loopback via the shared classifier,
// so fixtures inject an explicit loopback-only predicate. Production callers
// must use the default transport (no predicate override).
const fixtureTransport = createNodeHttpTransport({
  isAddressAllowed: (address) => address === "127.0.0.1",
});
// Fixture dialer: canonical public-IP URL -> localhost fixture server (above).
const dialLocal = (url, init) => {
  const u = new URL(url);
  return fixtureTransport(localBase + u.pathname + u.search, init);
};
const nodeDecode = createNodeBodyDecoder();
function fetchViaNode(path, limits = {}) {
  return fetchPage(`http://93.184.216.34${path}`, {
    transportFn: dialLocal,
    decodeBody: nodeDecode,
    limits,
  });
}
const directInit = (extra = {}) => ({
  method: "GET",
  headers: { "User-Agent": "EdgeReader/1.0 (+https://edgereader.example/operator)", Accept: "text/html" },
  signal: new AbortController().signal,
  ...extra,
});

try {
  // 1-4. Direct transport: raw encoded bytes, exactly one request each.
  for (const [name, expected, path] of [
    ["identity-raw", payloadBytes, "/identity"],
    ["gzip-raw", gz, "/gzip"],
    ["deflate-raw", df, "/deflate"],
    ["brotli-raw", br, "/brotli"],
  ]) {
    const beforeHits = hits.get(path) ?? 0;
    const res = await fixtureTransport(`${localBase}${path}`, directInit());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.deepEqual(await readAll(res.body), Buffer.from(expected), name);
    assert.equal((hits.get(path) ?? 0) - beforeHits, 1, `${name}: exactly one request`);
    check(`direct-${name}`);
  }

  // Header filtering: credentials/custom headers never reach the wire.
  {
    const res = await fixtureTransport(`${localBase}/identity`, {
      method: "GET",
      headers: {
        "User-Agent": "EdgeReader/1.0 (+https://edgereader.example/operator)",
        Cookie: "session=secret",
        Authorization: "Bearer secret",
        "X-Custom": "drop-me",
      },
      signal: new AbortController().signal,
    });
    await readAll(res.body);
    assert.equal(lastRequestHeaders.cookie, undefined);
    assert.equal(lastRequestHeaders.authorization, undefined);
    assert.equal(lastRequestHeaders["x-custom"], undefined);
    assert.match(lastRequestHeaders["user-agent"] ?? "", /^EdgeReader\/1\.0 /);
    check("direct-header-filtering");
  }

  // 16 (direct). Redirect response returned as-is; transport does not follow.
  {
    const beforeHits = hits.get("/redirect") ?? 0;
    const res = await fixtureTransport(`${localBase}/redirect`, directInit());
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/identity");
    await readAll(res.body);
    assert.equal((hits.get("/redirect") ?? 0) - beforeHits, 1);
    check("direct-redirect-not-followed");
  }

  // 13. Stream cancellation tears down the socket.
  {
    const res = await fixtureTransport(`${localBase}/hang`, directInit());
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await res.cancel();
    await waitNoSockets("stream-cancellation");
    check("direct-stream-cancellation");
  }

  // 14 (direct). AbortSignal propagation rejects and releases the socket.
  {
    const controller = new AbortController();
    const pending = fixtureTransport(
      `${localBase}/hang-headers`,
      directInit({ signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 60);
    await assert.rejects(pending, (err) => err && err.name === "AbortError");
    await waitNoSockets("request-abortion");
    check("direct-request-abortion");
  }

  // 15 (direct). Socket timeout rejects and releases the socket.
  {
    const timed = createNodeHttpTransport({
      timeoutMs: 80,
      isAddressAllowed: (address) => address === "127.0.0.1",
    });
    await assert.rejects(
      timed(`${localBase}/hang-headers`, directInit()),
      (err) => err && (err.name === "TimeoutError" || err.code === "ECONNRESET"),
    );
    await waitNoSockets("transport-timeout");
    check("direct-socket-timeout");
  }

  // Transport rejects non-http(s) and credentialed URLs without dialing.
  {
    await assert.rejects(nodeHttpTransport("ftp://127.0.0.1/x", directInit()), TypeError);
    await assert.rejects(nodeHttpTransport("http://user:pass@127.0.0.1/x", directInit()), TypeError);
    check("direct-url-rejection");
  }

  // 1-4 (pipeline). Exactly one decode through the shared fetcher.
  for (const [name, path] of [
    ["identity", "/identity"],
    ["gzip", "/gzip"],
    ["deflate", "/deflate"],
    ["brotli", "/brotli"],
  ]) {
    const out = await fetchViaNode(path);
    assert.equal(out.ok, true, name);
    if (out.ok) {
      assert.equal(out.body, PAYLOAD, name);
      assert.equal(out.redirectCount, 0);
    }
    check(`pipeline-${name}`);
  }

  // 5+7. Exact encoded and decoded limits together pass (gzip).
  {
    const out = await fetchViaNode("/gzip", {
      maxCompressedBytes: gz.length,
      maxDecompressedBytes: payloadBytes.length,
    });
    assert.equal(out.ok, true);
    check("pipeline-exact-encoded-and-decoded-limits");
  }
  // 6. Encoded limit minus one rejects.
  {
    const out = await fetchViaNode("/gzip", { maxCompressedBytes: gz.length - 1 });
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.code, "RESOURCE_LIMIT_EXCEEDED");
      assert.equal(out.reason, "compressed");
    }
    check("pipeline-encoded-limit-minus-one");
  }
  // 8. Decoded limit minus one rejects.
  {
    const out = await fetchViaNode("/gzip", { maxDecompressedBytes: payloadBytes.length - 1 });
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.code, "RESOURCE_LIMIT_EXCEEDED");
      assert.equal(out.reason, "decompressed");
    }
    check("pipeline-decoded-limit-minus-one");
  }

  // 9. Corrupt compression: structured decode failure, socket released.
  {
    const out = await fetchViaNode("/corrupt");
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.code, "UPSTREAM_FAILURE");
      assert.equal(out.reason, "decode");
    }
    await waitNoSockets("corrupt-compression");
    check("pipeline-corrupt-compression");
  }
  // 10. Unsupported content encoding rejected before decoding.
  {
    const out = await fetchViaNode("/bad-encoding");
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "UPSTREAM_FAILURE");
    check("pipeline-unsupported-encoding");
  }
  // 11. Unsupported content type rejected before body download.
  {
    const out = await fetchViaNode("/pdf");
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "UNSUPPORTED_CONTENT_TYPE");
    check("pipeline-unsupported-content-type");
  }
  // 12. Unicode split across chunks survives streaming UTF-8 decode.
  {
    const out = await fetchViaNode("/unicode-split");
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.body, UNICODE_HTML);
    check("pipeline-unicode-split-chunks");
  }
  // 14+15 (pipeline). Per-hop timeout aborts; socket released.
  {
    const out = await fetchViaNode("/hang", { perHopTimeoutMs: 100, totalTimeoutMs: 5_000 });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "TIMEOUT");
    await waitNoSockets("pipeline-timeout");
    check("pipeline-per-hop-timeout");
  }
  // 16 (pipeline). Shared redirect loop still stops at the fetcher cap.
  {
    const beforeHits = hits.get("/loop") ?? 0;
    const out = await fetchViaNode("/loop", { maxRedirects: 2 });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "RESOURCE_LIMIT_EXCEEDED");
    assert.equal((hits.get("/loop") ?? 0) - beforeHits, 3, "initial + 2 redirects");
    check("pipeline-redirect-cap");
  }
  // 17. Socket cleanup after mid-body failure; server still serves afterwards.
  {
    const out = await fetchViaNode("/abort-mid");
    assert.equal(out.ok, false);
    await waitNoSockets("mid-body-failure");
    const after = await fetchViaNode("/identity");
    assert.equal(after.ok, true);
    check("pipeline-socket-cleanup-after-failure");
  }
  // 18 (partial). Worker default decoder still decodes gzip/identity in Node's
  // web-stream implementation; full Worker behavior is covered by npm test.
  {
    assert.equal(typeof DecompressionStream, "function");
    const decoded = await readAll(webBodyDecoder(new Response(gz).body, "gzip"));
    assert.deepEqual(decoded, Buffer.from(payloadBytes));
    const identity = await readAll(webBodyDecoder(new Response(payloadBytes).body, "identity"));
    assert.deepEqual(identity, Buffer.from(payloadBytes));
    check("worker-decoder-identity-gzip");
  }

  console.log(
    JSON.stringify({ node: process.version, runtime: "native-node", checks: results, result: "ok" }),
  );
} finally {
  clearTimeout(watchdog);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}
