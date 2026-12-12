/**
 * Static transport through the real Node HTTP transport + shared fetcher +
 * destination policy, against a controlled localhost server. The router deps
 * dial localhost fixture server regardless of the canonical public-IP host
 * (fixture dialer, same pattern as the S2/S3 harnesses); robots.txt is served
 * by the same fixture server. No external network.
 */
import { createServer, type Server } from "node:http";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNodeBodyDecoder, createNodeHttpTransport } from "../src/node-http-transport";
import { OUTPUT_FIELDS, processUrl, type RouterDeps } from "../src/router";

const PAYLOAD =
  "<html><head><title>Fixture</title></head><body><p>Static fixture paragraph with enough text for compression checks 1234567890.</p></body></html>";
const payloadBytes = Buffer.from(PAYLOAD, "utf8");
const gz = gzipSync(payloadBytes);
const df = deflateSync(payloadBytes);
const br = brotliCompressSync(payloadBytes);

let server: Server;
let port = 0;
let hits: string[] = [];

function sendEncoded(
  res: import("node:http").ServerResponse,
  body: Buffer,
  encoding: string | null,
): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    ...(encoding ? { "content-encoding": encoding } : {}),
    "content-length": String(body.length),
  });
  res.end(body);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
    hits.push(path);
    switch (path) {
      case "/robots.txt":
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nDisallow: /private\n");
        return;
      case "/identity":
        return sendEncoded(res, payloadBytes, null);
      case "/gzip":
        return sendEncoded(res, gz, "gzip");
      case "/deflate":
        return sendEncoded(res, df, "deflate");
      case "/brotli":
        return sendEncoded(res, br, "br");
      case "/pdf":
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end("%PDF-1.4 fixture");
        return;
      case "/private":
        return sendEncoded(res, payloadBytes, null);
      case "/redir-private":
        res.writeHead(302, { location: "/private" });
        res.end();
        return;
      case "/hang":
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<html>partial");
        return;
      default:
        res.writeHead(404);
        res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function fixtureDeps(extra: Partial<RouterDeps> = {}): RouterDeps {
  const fixtureTransport = createNodeHttpTransport({
    isAddressAllowed: (address) => address === "127.0.0.1",
  });
  return {
    transportFn: (url, init) => {
      const u = new URL(url);
      return fixtureTransport(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    },
    decodeBody: createNodeBodyDecoder(),
    ssrfCheckFn: async () => ({ decision: "allow" as const, reason: "fixture", resolved: [] }),
    now: () => "2026-12-11T00:00:00.000Z",
    ...extra,
  };
}

const publicUrl = (path: string): string => `http://93.184.216.34${path}`;

describe("static transport via router", () => {
  it.each([
    ["identity", "/identity"],
    ["gzip", "/gzip"],
    ["deflate", "/deflate"],
    ["brotli", "/brotli"],
  ])("decodes %s exactly once to the original payload", async (_name, path) => {
    const item = await processUrl(publicUrl(path), 0, [...OUTPUT_FIELDS], fixtureDeps());
    expect(item.status).toBe("ok");
    expect(item.markdown).toContain("Static fixture paragraph");
    expect(item.error).toBeUndefined();
  });

  it("enforces exact encoded cap and rejects cap-minus-one", async () => {
    const okItem = await processUrl(publicUrl("/gzip"), 0, [...OUTPUT_FIELDS], fixtureDeps({
      fetchLimits: { maxCompressedBytes: gz.length },
    }));
    expect(okItem.status).toBe("ok");
    const denied = await processUrl(publicUrl("/gzip"), 0, [...OUTPUT_FIELDS], fixtureDeps({
      fetchLimits: { maxCompressedBytes: gz.length - 1 },
    }));
    expect(denied.status).toBe("error");
    expect(denied.error?.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("enforces exact decoded cap and rejects cap-minus-one", async () => {
    const okItem = await processUrl(publicUrl("/gzip"), 0, [...OUTPUT_FIELDS], fixtureDeps({
      fetchLimits: { maxDecompressedBytes: payloadBytes.length },
    }));
    expect(okItem.status).toBe("ok");
    const denied = await processUrl(publicUrl("/gzip"), 0, [...OUTPUT_FIELDS], fixtureDeps({
      fetchLimits: { maxDecompressedBytes: payloadBytes.length - 1 },
    }));
    expect(denied.status).toBe("error");
    expect(denied.error?.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("rejects unsupported content types as structured outcomes", async () => {
    const item = await processUrl(publicUrl("/pdf"), 0, [...OUTPUT_FIELDS], fixtureDeps());
    expect(item.status).toBe("error");
    expect(item.error?.code).toBe("UNSUPPORTED_CONTENT_TYPE");
    expect(item.markdown).toBeUndefined();
  });

  it("robots-denied destination receives zero page requests", async () => {
    hits = [];
    const item = await processUrl(publicUrl("/private"), 0, [...OUTPUT_FIELDS], fixtureDeps());
    expect(item.status).toBe("error");
    expect(item.error?.code).toBe("ROBOTS_DISALLOWED");
    expect(hits).not.toContain("/private");
  });

  it("redirect into a robots-denied destination is never requested", async () => {
    hits = [];
    const item = await processUrl(publicUrl("/redir-private"), 0, [...OUTPUT_FIELDS], fixtureDeps());
    expect(item.status).toBe("error");
    expect(item.error?.code).toBe("ROBOTS_DISALLOWED");
    expect(hits).toContain("/redir-private");
    expect(hits).not.toContain("/private");
  });

  it("per-hop timeout produces a structured TIMEOUT outcome", async () => {
    const item = await processUrl(publicUrl("/hang"), 0, [...OUTPUT_FIELDS], fixtureDeps({
      fetchLimits: { perHopTimeoutMs: 100, totalTimeoutMs: 2_000 },
    }));
    expect(item.status).toBe("error");
    expect(item.error?.code).toBe("TIMEOUT");
  });
});
