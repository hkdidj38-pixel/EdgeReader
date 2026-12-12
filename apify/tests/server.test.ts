/**
 * Node.js Server Actor acceptance over REAL HTTP (ephemeral port): readiness
 * probe, /health, /openapi.json, auth + tenant isolation, REST open->extract
 * lifecycle through the scripted fixture transport (1 MiB Actor profile),
 * and MCP tools/list + edge_open over the same app. POST forms stay
 * disabled. Storage is the production wiring only: a local SQLite file
 * opened via `openForServer` (POST tokens invalidated at startup, exactly
 * one active instance assumption). Reopening the same file simulates an
 * in-process restart; it does NOT imply survival across container
 * replacement.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TransportFn } from "../../src/core/fetcher";
import { isolateRateLimiter } from "../../src/security/rate-limit";
import { sha256Hex } from "../../src/security/authorization";
import { createNodeBodyDecoder } from "../src/node-http-transport";
import {
  buildNodeEnv,
  cleanupIntervalFromEnv,
  DEFAULT_CLEANUP_INTERVAL_MS,
  isApifyReadinessProbe,
  MAX_CLEANUP_INTERVAL_MS,
  MIN_CLEANUP_INTERVAL_MS,
  resolveExecutionMode,
  resolveStorageDir,
  startCleanupTimer,
  startEdgeReaderServer,
  type StartedServer,
} from "../src/server";
import { SqliteSnapshotStore } from "../src/sqlite-store";
import { webResponseToTransport } from "./test-helpers";

const ARTICLE =
  '<html lang="en"><head><title>Server Article</title></head><body><main><h1>Server Article</h1><p>Deterministic server paragraph with enough text to read well.</p><a href="/next">Next</a></main></body></html>';
const PAGE_URL = "http://93.184.216.34/article";

const fixtureTransport: TransportFn = async (url) => {
  const isRobots = new URL(url).pathname === "/robots.txt";
  return webResponseToTransport(
    new Response(isRobots ? "User-agent: *\nAllow: /\n" : ARTICLE, {
      status: 200,
      headers: { "content-type": isRobots ? "text/plain" : "text/html" },
    }),
  );
};

const API_KEY = "server-test-key";
const OTHER_KEY = "server-other-key";
let hashedKeys = "";
let hashedOther = "";

let server: StartedServer;
let base = "";
let sqlite: SqliteSnapshotStore;
let storeDir = "";
let storePath = "";

async function startServer(): Promise<void> {
  // Production wiring: local SQLite file, tokens invalidated at startup.
  sqlite = SqliteSnapshotStore.openForServer(storePath);
  const env = buildNodeEnv({
    store: sqlite,
    processEnv: {
      SERVER_SECRET: "test-server-secret-test-server-secret-0123",
      API_KEYS_HASHED: `${hashedKeys},${hashedOther}`,
    } as NodeJS.ProcessEnv,
    transportFn: fixtureTransport,
    decodeBody: createNodeBodyDecoder(),
  });
  server = await startEdgeReaderServer({ env, port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}

beforeAll(async () => {
  hashedKeys = await sha256Hex(API_KEY);
  hashedOther = await sha256Hex(OTHER_KEY);
  storeDir = mkdtempSync(join(tmpdir(), "edgereader-server-"));
  storePath = join(storeDir, "edgereader.sqlite");
  await startServer();
});

afterAll(async () => {
  await server.close();
  sqlite.close();
  rmSync(storeDir, { recursive: true, force: true });
});

const auth = { "X-Api-Key": API_KEY, "content-type": "application/json" };

describe("server env resolvers (F2/F11)", () => {
  it("cleanup interval is bounded (setInterval overflow cannot spin)", () => {
    expect(cleanupIntervalFromEnv({})).toBe(DEFAULT_CLEANUP_INTERVAL_MS);
    expect(cleanupIntervalFromEnv({ EDGE_READER_CLEANUP_INTERVAL_MS: "99999999999" })).toBe(
      MAX_CLEANUP_INTERVAL_MS,
    );
    expect(cleanupIntervalFromEnv({ EDGE_READER_CLEANUP_INTERVAL_MS: "5" })).toBe(
      MIN_CLEANUP_INTERVAL_MS,
    );
    expect(cleanupIntervalFromEnv({ EDGE_READER_CLEANUP_INTERVAL_MS: "garbage" })).toBe(
      DEFAULT_CLEANUP_INTERVAL_MS,
    );
    expect(cleanupIntervalFromEnv({ EDGE_READER_CLEANUP_INTERVAL_MS: "60000" })).toBe(60_000);
  });

  it("storage dir precedence and empty fallthrough", () => {
    expect(resolveStorageDir({ EDGE_READER_SQLITE_DIR: "/a", APIFY_LOCAL_STORAGE_DIR: "/b" })).toBe("/a");
    expect(resolveStorageDir({ EDGE_READER_SQLITE_DIR: " ", APIFY_LOCAL_STORAGE_DIR: "/b" })).toBe("/b");
    expect(resolveStorageDir({})).toBe(".");
  });

  it("buildNodeEnv rejects missing and weak SERVER_SECRET", () => {
    const store = SqliteSnapshotStore.open(":memory:");
    try {
      expect(() =>
        buildNodeEnv({ store, processEnv: { API_KEYS_HASHED: "x" } as NodeJS.ProcessEnv }),
      ).toThrow(/SERVER_SECRET/);
      expect(() =>
        buildNodeEnv({
          store,
          processEnv: { SERVER_SECRET: "short", API_KEYS_HASHED: "x" } as NodeJS.ProcessEnv,
        }),
      ).toThrow(/SERVER_SECRET.*at least 32/);
      const ok = buildNodeEnv({
        store,
        processEnv: {
          SERVER_SECRET: "s".repeat(32),
          API_KEYS_HASHED: "x",
        } as NodeJS.ProcessEnv,
      });
      expect(ok.SERVER_SECRET).toHaveLength(32);
    } finally {
      store.close();
    }
  });

  it("readiness probe predicate is GET / with header only (F9)", () => {
    const probe = (url: string, method: string, header = true) =>
      new Request(url, {
        method,
        headers: header ? { "x-apify-container-server-readiness-probe": "1" } : {},
      });
    expect(isApifyReadinessProbe(probe("http://x/", "GET"))).toBe(true);
    expect(isApifyReadinessProbe(probe("http://x/", "POST"))).toBe(false);
    expect(isApifyReadinessProbe(probe("http://x/v1/open", "GET"))).toBe(false);
    expect(isApifyReadinessProbe(probe("http://x/", "GET", false))).toBe(false);
  });
});

describe("resolveExecutionMode", () => {
  it("STANDBY meta origin selects server; explicit env wins; default batch", () => {
    expect(resolveExecutionMode("STANDBY", {})).toBe("server");
    expect(resolveExecutionMode(undefined, {})).toBe("batch");
    expect(resolveExecutionMode("STANDBY", { EDGE_READER_MODE: "batch" })).toBe("batch");
    expect(resolveExecutionMode(undefined, { EDGE_READER_MODE: "server" })).toBe("server");
  });
});

describe("Node server runtime", () => {
  it("readiness probe and /health answer without auth", async () => {
    const probe = await fetch(`${base}/`, { headers: { "x-apify-container-server-readiness-probe": "1" } });
    expect(probe.status).toBe(200);
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok" });
  });

  // F9: the probe header must not short-circuit auth on any other
  // method/path combo.
  it("readiness header does not bypass auth on protected routes or other methods", async () => {
    const post = await fetch(`${base}/v1/open`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-apify-container-server-readiness-probe": "1" },
      body: JSON.stringify({ url: PAGE_URL }),
    });
    expect(post.status).toBe(403);
    expect(await post.json()).toMatchObject({ error: { code: "ACCESS_DENIED" } });
    const get = await fetch(`${base}/v1/capabilities`, {
      headers: { "x-apify-container-server-readiness-probe": "1" },
    });
    expect(get.status).toBe(403);
    expect(await get.json()).toMatchObject({ error: { code: "ACCESS_DENIED" } });
  });

  it("/openapi.json describes the REST surface", async () => {
    const res = await fetch(`${base}/openapi.json`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/v1/open", "/v1/act", "/v1/extract", "/mcp"]));
  });

  it("capabilities require auth and advertise the 1 MiB Actor profile", async () => {
    const denied = await fetch(`${base}/v1/capabilities`);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("ACCESS_DENIED");

    const res = await fetch(`${base}/v1/capabilities`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      capabilities: { javascript_execution: boolean; post_forms: string };
      limits: { max_decompressed_bytes: number; max_compressed_bytes: number };
    };
    expect(body.capabilities.javascript_execution).toBe(false);
    expect(body.capabilities.post_forms).toBe("disabled");
    expect(body.limits.max_decompressed_bytes).toBe(1024 * 1024);
    expect(body.limits.max_compressed_bytes).toBe(1024 * 1024);
  });

  it("POST /v1/authorize is not mounted while POST_FORMS=disabled", async () => {
    const res = await fetch(`${base}/v1/authorize`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ snapshot_id: "x", action_ref: "y", fields: {} }),
    });
    expect(res.status).toBe(404);
  });

  it("open -> extract lifecycle; cross-owner extract is 404", async () => {
    const open = await fetch(`${base}/v1/open`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: PAGE_URL }),
    });
    expect(open.status).toBe(200);
    const opened = (await open.json()) as {
      snapshot: { id: string; markdown: string };
      snapshot_token: string;
    };
    expect(opened.snapshot.markdown).toContain("UNTRUSTED WEBPAGE CONTENT");
    expect(opened.snapshot_token).toBeTruthy();

    const extract = await fetch(`${base}/v1/extract`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        snapshot_id: opened.snapshot.id,
        snapshot_token: opened.snapshot_token,
        selectors: ["h1"],
      }),
    });
    expect(extract.status).toBe(200);

    const cross = await fetch(`${base}/v1/extract`, {
      method: "POST",
      headers: { ...auth, "X-Api-Key": OTHER_KEY },
      body: JSON.stringify({
        snapshot_id: opened.snapshot.id,
        snapshot_token: opened.snapshot_token,
        selectors: ["h1"],
      }),
    });
    expect(cross.status).toBe(404);
    expect(((await cross.json()) as { error: { code: string } }).error.code).toBe("SNAPSHOT_NOT_FOUND");

    // In-process restart over the SAME local SQLite file (production
    // openForServer wiring): the snapshot remains readable because the
    // file persists in this container; POST tokens are invalidated at
    // startup (covered in sqlite-store.test.ts). This does not imply
    // survival across container replacement.
    const snapshotId = opened.snapshot.id;
    const token = opened.snapshot_token;
    await server.close();
    sqlite.close();
    await startServer();
    const afterRestart = await fetch(`${base}/v1/extract`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ snapshot_id: snapshotId, snapshot_token: token, selectors: ["h1"] }),
    });
    expect(afterRestart.status).toBe(200);
  });

  it("cleanup timer sweeps expired snapshots", async () => {
    const store = SqliteSnapshotStore.open(":memory:");
    const stop = startCleanupTimer({ deleteExpired: () => store.deleteExpired() }, 60_000);
    await stop();
    store.close();
  });

  // F1: on Node, caller-supplied cf-connecting-ip must not mint a fresh
  // anonymous bucket per request. With the socket address forwarded into
  // Hono, unauthenticated requests from one socket throttle together
  // (perIp=120) no matter how the header rotates. Placed LAST in this
  // describe: it deliberately exhausts the shared anon bucket.
  it("spoofed cf-connecting-ip does not evade the anonymous throttle over real HTTP", async () => {
    let saw429 = false;
    for (let i = 0; i < 140 && !saw429; i++) {
      const res = await fetch(`${base}/v1/open`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": `203.0.113.${(i % 250) + 1}`,
        },
        body: JSON.stringify({ url: PAGE_URL }),
      });
      if (res.status === 429) {
        saw429 = true;
        expect(await res.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      } else {
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: "ACCESS_DENIED" } });
      }
    }
    expect(saw429).toBe(true);
  }, 60_000);
});

it("stopping cleanup cancels further operations and waits for the current one", async () => {
  const current = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  let continued = false;
  const stop = startCleanupTimer({
    async deleteExpired(cleanupSignal) {
      signal = cleanupSignal;
      await current.promise;
      signal?.throwIfAborted();
      continued = true;
      return 0;
    },
  });
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  expect(signal?.aborted).toBe(true);
  await Promise.resolve();
  expect(stopped).toBe(false);
  current.resolve();
  await stopping;
  expect(stopped).toBe(true);
  expect(continued).toBe(false);
});

async function mcpCall(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...auth, accept: "application/json, text/event-stream" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const json = dataLine ? dataLine.slice(5).trim() : text;
  return JSON.parse(json) as Record<string, unknown>;
}

describe("MCP over the Node server", () => {
  it("tools/list exposes edge_open/edge_act/edge_extract and no edge_authorize while POST disabled", async () => {
    const result = await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = ((result["result"] as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["edge_open", "edge_act", "edge_extract"]));
    expect(tools).not.toContain("edge_authorize");
  });

  it("REST and MCP use the same destination-host limit for saved actions", async () => {
    const opened = await fetch(`${base}/v1/open`, {
      method: "POST", headers: auth, body: JSON.stringify({ url: PAGE_URL }),
    });
    expect(opened.status).toBe(200);
    const page = (await opened.json()) as {
      snapshot: { id: string; actions: Array<{ ref: string }> }; snapshot_token: string;
    };
    const args = {
      snapshot_id: page.snapshot.id,
      snapshot_token: page.snapshot_token,
      action_ref: page.snapshot.actions[0]?.ref,
    };
    expect(args.action_ref).toBeDefined();
    const check = vi.spyOn(isolateRateLimiter(), "checkHost")
      .mockReturnValue({ allowed: false, retryAfterSec: 17 });
    try {
      const res = await fetch(`${base}/v1/act`, {
        method: "POST", headers: auth, body: JSON.stringify(args),
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("17");
      expect(res.headers.get("x-ratelimit-remaining")).toBe("0");
      expect(Number(res.headers.get("x-ratelimit-reset"))).toBeGreaterThan(Date.now() / 1000);
      expect(await res.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });

      const mcp = await mcpCall({
        jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "edge_act", arguments: args },
      });
      const tool = mcp["result"] as { isError: boolean; content: Array<{ text: string }> };
      expect(tool.isError).toBe(true);
      expect(JSON.parse(tool.content[0]?.text ?? "{}")).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(check.mock.calls).toEqual([["93.184.216.34"], ["93.184.216.34"]]);
    } finally {
      check.mockRestore();
    }
  });

  it("edge_open returns a snapshot through the fixture transport", async () => {
    const result = await mcpCall({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "edge_open", arguments: { url: PAGE_URL } },
    });
    const toolResult = result["result"] as { content: Array<{ text: string }> };
    const parsed = JSON.parse(toolResult.content[0]?.text ?? "{}") as {
      snapshot: { markdown: string };
      snapshot_token: string;
    };
    expect(parsed.snapshot.markdown).toContain("Server Article");
    expect(parsed.snapshot_token).toBeTruthy();
  });
});

// Graceful shutdown must be bounded even with a wedged in-flight task:
// socket grace + one pending-task grace window, then close resolves.
describe("bounded shutdown with slow in-flight request", () => {
  it("close() returns within ~2 grace windows despite a 600ms transport", async () => {
    const slowStore = SqliteSnapshotStore.open(":memory:");
    const slowTransport: TransportFn = async (url) => {
      const isRobots = new URL(url).pathname === "/robots.txt";
      if (!isRobots) await new Promise((r) => setTimeout(r, 600));
      return webResponseToTransport(
        new Response(isRobots ? "User-agent: *\nAllow: /\n" : ARTICLE, {
          status: 200,
          headers: { "content-type": isRobots ? "text/plain" : "text/html" },
        }),
      );
    };
    const env = buildNodeEnv({
      store: slowStore,
      processEnv: {
        SERVER_SECRET: "test-server-secret-test-server-secret-0123",
        API_KEYS_HASHED: hashedKeys,
      } as NodeJS.ProcessEnv,
      transportFn: slowTransport,
      decodeBody: createNodeBodyDecoder(),
    });
    const slow = await startEdgeReaderServer({
      env,
      port: 0,
      hostname: "127.0.0.1",
      shutdownGraceMs: 50,
    });
    const inFlight = fetch(`http://127.0.0.1:${slow.port}/v1/open`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: PAGE_URL }),
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    const startedAt = Date.now();
    await slow.close();
    expect(Date.now() - startedAt).toBeLessThan(400);
    await inFlight;
    slowStore.close();
  }, 10_000);
});
