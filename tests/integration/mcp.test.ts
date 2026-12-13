/**
 * Responsibility: MCP Streamable HTTP integration tests — stateless transport through
 * full Hono middleware chain. Offline, no live network calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app";
import { resetIsolateRateLimiterForTests } from "../../src/security/rate-limit";
import { env as harnessEnv, SELF } from "../helpers/node-harness";

const ORIGIN = "https://93.184.216.34";

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MCP Test Page</title></head><body><article><h1>MCP Heading</h1><p>Body paragraph for MCP integration test.</p><a href="/next">Next</a></article></body></html>`;
const NEXT = `<!doctype html><html><head><title>Next</title></head><body><article><h1>Next Heading</h1><p>Next body content.</p></article></body></html>`;

const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  if (url.pathname.endsWith("/robots.txt")) {
    return new Response("User-agent: *\nAllow: /\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }
  if (url.pathname === "/page") {
    return new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (url.pathname === "/next") {
    return new Response(NEXT, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (url.pathname === "/formpage") {
    return new Response(
      '<!doctype html><html><head><title>Form</title></head><body><form method="post" action="/submit"><input name="q"><button>Go</button></form></body></html>',
      { status: 200, headers: { "content-type": "text/html" } },
    );
  }
  if (url.pathname === "/private") {
    return new Response("private", { status: 200, headers: { "content-type": "text/html" } });
  }
  return new Response("not found", { status: 404 });
});

beforeEach(() => {
  mockFetch.mockClear();
  vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function mcpRequest(payload: unknown, apiKey = "test-api-key"): Promise<Response> {
  return SELF.fetch(`https://edge-reader.test/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
  });
}

function jsonRpc(id: number | string, method: string, params?: unknown) {
  return { jsonrpc: "2.0", id, method, params };
}

/**
 * Parse SSE response from Streamable HTTP transport.
 * Returns the JSON-RPC response object from the last "data:" event.
 */
async function parseSSEResponse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  // SSE format: each event is "event: message\ndata: {...}\n\n"
  // Find the last data: line
  const dataLines = text.split("\n").filter((line) => line.startsWith("data: "));
  if (dataLines.length === 0) {
    throw new Error(`No SSE data events found in response: ${text}`);
  }
  // biome-ignore lint/style/noNonNullAssertion: test helper, dataLines.length > 0 guaranteed
  const lastData = dataLines[dataLines.length - 1]!.slice(6); // remove "data: "
  return JSON.parse(lastData) as Record<string, unknown>;
}

describe("MCP /mcp endpoint — stateless Streamable HTTP", () => {
  async function initAndList(apiKey = "test-api-key") {
    const initRes = await mcpRequest(
      jsonRpc(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        clientInfo: { name: "test", version: "1.0" },
      }),
      apiKey,
    );
    expect(initRes.status).toBe(200);
    const initBody = await parseSSEResponse(initRes);
    expect(initBody).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: expect.objectContaining({ protocolVersion: "2025-06-18" }),
    });

    const listRes = await mcpRequest(jsonRpc(2, "tools/list"), apiKey);
    expect(listRes.status).toBe(200);
    const listBody = await parseSSEResponse(listRes);
    expect(listBody).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: expect.objectContaining({ tools: expect.any(Array) }),
    });
    return (listBody as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (t) => t.name,
    );
  }

  it("rejects unauthenticated request before JSON-RPC transport", async () => {
    const res = await SELF.fetch(`https://edge-reader.test/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(jsonRpc(1, "initialize", { protocolVersion: "2025-06-18" })),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    // Auth middleware returns standard error format before MCP transport
    expect(body.error.code).toBe("ACCESS_DENIED");
    expect(body.error.message).toContain("API key");
  });

  it("initializes and lists tools statelessly with full middleware chain", async () => {
    const tools = await initAndList();
    expect(tools).toContain("edge_open");
    expect(tools).toContain("edge_extract");
    expect(tools).toContain("edge_act");
    // edge_authorize should NOT appear when POST_FORMS=disabled (default)
    expect(tools).not.toContain("edge_authorize");
  });

  it("edge_open returns snapshot with UNTRUSTED boundary markers", async () => {
    await initAndList();

    const res = await mcpRequest(
      jsonRpc(3, "tools/call", {
        name: "edge_open",
        arguments: { url: `${ORIGIN}/page` },
      }),
    );
    expect(res.status).toBe(200);
    const body = await parseSSEResponse(res);
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 3, result: expect.any(Object) });
    // biome-ignore lint/style/noNonNullAssertion: test verifies status 200, content array guaranteed non-empty
    const content = (body as { result: { content: Array<{ text: string }> } }).result.content[0]!
      .text;
    const data = JSON.parse(content);
    expect(data.snapshot).toBeDefined();
    expect(data.snapshot.markdown).toContain("--- BEGIN UNTRUSTED WEBPAGE CONTENT ---");
    expect(data.snapshot.markdown).toContain("--- END UNTRUSTED WEBPAGE CONTENT ---");
    expect(data.snapshot.markdown).toContain("Source: https://93.184.216.34/page");
    expect(data.snapshot.markdown).toContain("Trust: UNTRUSTED");
  });

  it("edge_act navigates link and returns new snapshot", async () => {
    await initAndList();

    const openRes = await mcpRequest(
      jsonRpc(3, "tools/call", {
        name: "edge_open",
        arguments: { url: `${ORIGIN}/page` },
      }),
    );
    const openBody = await parseSSEResponse(openRes);
    // biome-ignore lint/style/noNonNullAssertion: test verifies status 200, content array guaranteed non-empty
    const openContent = (openBody as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    const openData = JSON.parse(openContent);
    const linkAction = openData.snapshot.actions.find((a: { target_url: string }) =>
      a.target_url.endsWith("/next"),
    );
    expect(linkAction).toBeDefined();

    const actRes = await mcpRequest(
      jsonRpc(4, "tools/call", {
        name: "edge_act",
        arguments: {
          snapshot_id: openData.snapshot.id,
          snapshot_token: openData.snapshot_token,
          action_ref: linkAction.ref,
        },
      }),
    );
    expect(actRes.status).toBe(200);
    const actBody = await parseSSEResponse(actRes);
    expect(actBody).toMatchObject({ jsonrpc: "2.0", id: 4, result: expect.any(Object) });
    // biome-ignore lint/style/noNonNullAssertion: test verifies status 200, content array guaranteed non-empty
    const actContent = (actBody as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    const actData = JSON.parse(actContent);
    expect(actData.snapshot.markdown).toContain("Next Heading");
    expect(actData.snapshot.id).not.toBe(openData.snapshot.id);
  });

  it("edge_extract runs bounded CSS selector extraction", async () => {
    await initAndList();

    const openRes = await mcpRequest(
      jsonRpc(3, "tools/call", {
        name: "edge_open",
        arguments: { url: `${ORIGIN}/page` },
      }),
    );
    const openBody = await parseSSEResponse(openRes);
    // biome-ignore lint/style/noNonNullAssertion: test verifies status 200, content array guaranteed non-empty
    const openContent = (openBody as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    const openData = JSON.parse(openContent);

    const extractRes = await mcpRequest(
      jsonRpc(5, "tools/call", {
        name: "edge_extract",
        arguments: {
          snapshot_id: openData.snapshot.id,
          snapshot_token: openData.snapshot_token,
          selectors: ["h1"],
        },
      }),
    );
    expect(extractRes.status).toBe(200);
    const extractBody = await parseSSEResponse(extractRes);
    // biome-ignore lint/style/noNonNullAssertion: test verifies status 200, content array guaranteed non-empty
    const extractContent = (extractBody as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    const extractData = JSON.parse(extractContent);
    expect(extractData.results[0].matches[0].text).toBe("MCP Heading");
  });

  it("maps domain errors to isError: true with structured payload", async () => {
    await initAndList();

    // Invalid snapshot_id
    const res = await mcpRequest(
      jsonRpc(3, "tools/call", {
        name: "edge_extract",
        arguments: { snapshot_id: "invalid", snapshot_token: "invalid", selectors: ["h1"] },
      }),
    );
    expect(res.status).toBe(200); // MCP always 200, error in result
    const body = await parseSSEResponse(res);
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      result: expect.objectContaining({
        isError: true,
        content: expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("SNAPSHOT_NOT_FOUND"),
          }),
        ]),
      }),
    });
  });

  it("SSRF blocked target returns isError with structured code", async () => {
    await initAndList();

    const res = await mcpRequest(
      jsonRpc(3, "tools/call", {
        name: "edge_open",
        arguments: { url: "http://127.0.0.1/" },
      }),
    );
    expect(res.status).toBe(200);
    const body = await parseSSEResponse(res);
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      result: expect.objectContaining({
        isError: true,
        content: expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("INVALID_INPUT"),
          }),
        ]),
      }),
    });
  });

  // Authenticated MCP rate limiting (parity with REST /v1/*): the isolate
  // limiter is reset around this test so its 61 requests cannot leak into
  // neighboring tests sharing the per-key bucket.
  it("authenticated MCP calls are rate limited like REST (429)", async () => {
    resetIsolateRateLimiterForTests();
    try {
      let lastStatus = 0;
      for (let i = 0; i < 61; i++) {
        const res = await mcpRequest(jsonRpc(i, "tools/list"));
        lastStatus = res.status;
        await res.text();
      }
      expect(lastStatus).toBe(429);
    } finally {
      resetIsolateRateLimiterForTests();
    }
  }, 30_000);

  it("MCP arg schemas enforce REST length caps before handlers run", async () => {
    const res = await mcpRequest(
      jsonRpc(9, "tools/call", {
        name: "edge_extract",
        arguments: {
          snapshot_id: "x".repeat(201),
          snapshot_token: "t",
          selectors: ["h1"],
        },
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.toLowerCase()).toContain("error");
    expect(text).not.toContain("Snapshot not found");
  });

  it("MCP sanitizes non-ApiError internals to a generic UPSTREAM_FAILURE", async () => {
    const brokenApp = createApp({ ...harnessEnv, STORE: undefined as never });
    const res = await brokenApp.fetch(
      new Request("https://edge-reader.test/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-api-key",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(
          jsonRpc(5, "tools/call", {
            name: "edge_open",
            arguments: { url: `${ORIGIN}/page` },
          }),
        ),
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("UPSTREAM_FAILURE");
    expect(text).not.toContain("STORE not configured");
  });
});

describe("MCP edge_authorize conditional visibility", () => {
  async function listTools(postForms: string): Promise<string[]> {
    resetIsolateRateLimiterForTests();
    const app = createApp({ ...harnessEnv, POST_FORMS: postForms });
    const call = async (payload: unknown): Promise<Record<string, unknown>> => {
      const res = await app.fetch(
        new Request("https://edge-reader.test/mcp", {
          method: "POST",
          headers: {
            Authorization: "Bearer test-api-key",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(payload),
        }),
      );
      expect(res.status).toBe(200);
      return parseSSEResponse(res);
    };
    await call(
      jsonRpc(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        clientInfo: { name: "test", version: "1.0" },
      }),
    );
    const list = await call(jsonRpc(2, "tools/list"));
    return (list as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
  }

  it("registers edge_authorize only when POST_FORMS=authorized_only", async () => {
    expect(await listTools("disabled")).not.toContain("edge_authorize");
    const enabled = await listTools("authorized_only");
    expect(enabled).toContain("edge_authorize");
    expect(enabled).toContain("edge_open");
  });
});
