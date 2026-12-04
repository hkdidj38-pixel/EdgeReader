/**
 * Responsibility: Security regression tests for EDR-002 — the 4 MiB request-body cap must
 * be enforced on actual bytes consumed, not only on the declared Content-Length: chunked
 * bodies without Content-Length, exact-boundary bodies, malformed JSON, aborted streams,
 * and REST/MCP parity. Offline.
 */
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import m1 from "../../migrations/0001_initial.sql?raw";
import m2 from "../../migrations/0002_authorization_tokens.sql?raw";
import m3 from "../../migrations/0003_snapshot_content_html.sql?raw";

const AUTH = { authorization: "Bearer test-api-key" };
const DB = (env as unknown as { DB: D1Database }).DB;
const CAP = 4 * 1024 * 1024;

function splitSql(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Body Cap</title></head>
<body><article><h1>Body Cap Heading</h1><p>Enough body text for the main-content heuristic.</p></article></body></html>`;

const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  if (url.pathname.endsWith("/robots.txt")) {
    return new Response("User-agent: *\nAllow: /\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }
  return new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
});

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** A JSON body of exactly `totalBytes` ASCII bytes with the size in the url field. */
function bodyOfExactly(totalBytes: number): string {
  const prefix = '{"url":"https://93.184.216.34/page?p=';
  const suffix = '"}';
  const pad = totalBytes - prefix.length - suffix.length;
  if (pad < 0) throw new Error("requested body smaller than envelope");
  return `${prefix}${"x".repeat(pad)}${suffix}`;
}

beforeAll(async () => {
  await applyD1Migrations(DB, [
    { name: "0001_initial", queries: splitSql(m1) },
    { name: "0002_authorization_tokens", queries: splitSql(m2) },
    { name: "0003_snapshot_content_html", queries: splitSql(m3) },
  ]);
});

beforeEach(() => {
  mockFetch.mockClear();
  vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function postOpen(body: BodyInit, contentType = "application/json"): Promise<Response> {
  return SELF.fetch("https://edge-reader.test/v1/open", {
    method: "POST",
    headers: { ...AUTH, "content-type": contentType },
    body,
  });
}

describe("EDR-002: 4 MiB request-body cap on actual bytes", () => {
  it("declared Content-Length over the cap is rejected early (413)", async () => {
    const res = await postOpen(bodyOfExactly(CAP + 1));
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("chunked body (no Content-Length) over the cap is rejected on actual bytes (413)", async () => {
    const res = await postOpen(streamOf(bodyOfExactly(CAP + 1024)));
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("body exactly at the cap passes the size gate (schema errors, not 413)", async () => {
    const res = await postOpen(bodyOfExactly(CAP));
    expect(res.status).toBe(400); // zod: url max 8192 — proves the gate let it through
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("chunked body exactly at the cap passes the size gate", async () => {
    const res = await postOpen(streamOf(bodyOfExactly(CAP)));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("small chunked body (no Content-Length) still works", async () => {
    const res = await postOpen(streamOf(JSON.stringify({ url: "https://93.184.216.34/page" })));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { snapshot: { markdown: string } };
    expect(body.snapshot.markdown).toContain("Body Cap Heading");
  });

  it("malformed JSON below the cap is INVALID_INPUT (400), not 413", async () => {
    const res = await postOpen("{not json at all");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("aborted stream body fails closed with a clean error", async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"url":"https://93.184.216'));
        controller.error(new Error("client aborted"));
      },
    });
    const res = await postOpen(failing);
    expect([400, 413]).toContain(res.status);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("MCP applies the same 4 MiB cap (413 over, 200 within)", async () => {
    const big = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
        pad: "x".repeat(CAP + 1024),
      },
    });
    const overRes = await SELF.fetch("https://edge-reader.test/mcp", {
      method: "POST",
      headers: {
        ...AUTH,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: big,
    });
    expect(overRes.status).toBe(413);

    const small = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        clientInfo: { name: "t", version: "1" },
      },
    });
    const okRes = await SELF.fetch("https://edge-reader.test/mcp", {
      method: "POST",
      headers: {
        ...AUTH,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: small,
    });
    expect(okRes.status).toBe(200);
  });
});
