/**
 * Responsibility: Apify Server Actor (standby) HTTP runtime. Serves the one
 * shared Hono app (REST + MCP) over Node.js 24 via @hono/node-server on the
 * Apify-assigned container port, with the pinned Node transport, the 1 MiB
 * Actor fetch profile, SQLite+KV durable snapshots, an hourly expired-
 * snapshot sweeper (the supported replacement for the Worker cron), the
 * platform readiness-probe short-circuit, and graceful shutdown.
 *
 * AUTH ON HOSTED APIPY: the platform authenticates the caller's Apify token
 * (Authorization: Bearer, removed before forwarding) and sets
 * X-Apify-User-ID. EdgeReader's own API-key auth is unchanged and applies on
 * top; send the EdgeReader key as X-Api-Key (or as Authorization with the
 * Apify token in X-Apify-Authorization). POST form execution stays disabled
 * unless the operator sets POST_FORMS=authorized_only.
 *
 * RATE LIMITING NOTE: buckets are per-process (per Server Actor run), as they
 * were per Worker isolate. Apify additionally rate-limits per user account at
 * the platform edge; neither is a globally distributed per-key limiter and
 * this runtime does not claim one.
 */

import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import type { Context } from "hono";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";
import type { SnapshotStore } from "../../src/storage/store";
import type { KvPort } from "./durable-store";
import { createNodeBodyDecoder, createNodeHttpTransport } from "./node-http-transport";
import { ACTOR_FETCH_LIMITS } from "./router";

export type ExecutionMode = "server" | "batch";

/**
 * Decide the execution interface (verified against the Apify SDK: after
 * Actor.init(), Actor.configuration.metaOrigin is "STANDBY" for server-interface
 * runs and unset/INPUT-origin otherwise). Explicit EDGE_READER_MODE wins for
 * local/container runs; default is batch (input interface), preserving the
 * pre-existing container behavior.
 *
 * SDK v4 note: the configuration is exposed as `Actor.configuration`
 * (fields containerPort/metaOrigin), not the older `Actor.config.get(...)`.
 */
export function resolveExecutionMode(
  metaOrigin: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ExecutionMode {
  if (env.EDGE_READER_MODE === "server" || env.EDGE_READER_MODE === "batch") {
    return env.EDGE_READER_MODE;
  }
  return metaOrigin === "STANDBY" ? "server" : "batch";
}

export const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

export function cleanupIntervalFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.EDGE_READER_CLEANUP_INTERVAL_MS ?? "");
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_CLEANUP_INTERVAL_MS;
}

/** Hourly sweeper replacement for the Worker cron trigger. Returns a stop function. */
export function startCleanupTimer(
  store: SnapshotStore,
  intervalMs: number = DEFAULT_CLEANUP_INTERVAL_MS,
): () => void {
  const run = (): void => {
    void store.deleteExpired().catch(() => {
      console.error(JSON.stringify({ event: "snapshot-cleanup-failed" }));
    });
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Adapt an SDK KeyValueStore (Actor.openKeyValueStore()) to the KvPort. setValue(key, null) deletes. */
export function createApifyKvPort(store: {
  getValue(key: string): Promise<unknown>;
  setValue(key: string, value: unknown): Promise<void>;
}): KvPort {
  return {
    get: (key) => store.getValue(key),
    set: (key, value) => store.setValue(key, value),
    delete: async (key) => {
      await store.setValue(key, null);
    },
  };
}

export interface NodeEnvOptions {
  store: SnapshotStore;
  processEnv?: NodeJS.ProcessEnv;
  transportFn?: Env["transportFn"];
  decodeBody?: Env["decodeBody"];
  fetchLimits?: Env["fetchLimits"];
}

/**
 * Build the validated deployment Env for the Node.js server from process env.
 * Public vars default to the wrangler.toml [vars] values (POST_FORMS stays
 * "disabled"); secrets SERVER_SECRET and API_KEYS_HASHED are required and
 * never defaulted. Throws naming only the missing variable names.
 */
export function buildNodeEnv(options: NodeEnvOptions): Env {
  const src = options.processEnv ?? process.env;
  const missing: string[] = [];
  if (!src.SERVER_SECRET) missing.push("SERVER_SECRET");
  if (!src.API_KEYS_HASHED) missing.push("API_KEYS_HASHED");
  if (missing.length > 0) {
    throw new Error(`Missing required server env vars: ${missing.join(", ")}`);
  }
  return {
    STORE: options.store,
    transportFn: options.transportFn ?? createNodeHttpTransport(),
    decodeBody: options.decodeBody ?? createNodeBodyDecoder(),
    fetchLimits: options.fetchLimits ?? ACTOR_FETCH_LIMITS,
    API_KEYS_HASHED: src.API_KEYS_HASHED as string,
    SERVER_SECRET: src.SERVER_SECRET as string,
    POST_FORMS: src.POST_FORMS ?? "disabled",
    ROBOTS_POLICY: src.ROBOTS_POLICY ?? "fail_closed",
    EGRESS_MODE: src.EGRESS_MODE ?? "public",
    ALLOW_SINGLE_LABEL_HOSTS: src.ALLOW_SINGLE_LABEL_HOSTS ?? "false",
    SNAPSHOT_TTL_SECONDS: src.SNAPSHOT_TTL_SECONDS ?? "900",
  };
}

export interface StartedServer {
  server: Server;
  port: number;
  close(): Promise<void>;
}

/**
 * Socket remote address injected by @hono/node-server as c.env.server.incoming
 * (the same source its conninfo helper reads). Read structurally here to avoid
 * a second copy of hono types in the apify package graph.
 */
function nodeClientIp(c: Context): string {
  const server = (c.env as { server?: { incoming?: { socket?: { remoteAddress?: string } } } } | undefined)
    ?.server;
  return server?.incoming?.socket?.remoteAddress ?? c.req.header("cf-connecting-ip") ?? "unknown";
}

/**
 * Start the HTTP server on `port` (0 = ephemeral, tests). The readiness
 * probe (GET / with x-apify-container-server-readiness-probe) is answered
 * before the app so platform checks never consume auth/rate-limit budget.
 */
export async function startEdgeReaderServer(options: {
  env: Env;
  port: number;
  hostname?: string;
}): Promise<StartedServer> {
  const app = createApp(options.env, { clientIpResolver: nodeClientIp });
  const listener = getRequestListener(async (request: Request) => {
    if (request.headers.get("x-apify-container-server-readiness-probe")) {
      return new Response("ok\n", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return app.fetch(request);
  });
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname ?? "0.0.0.0", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  let closed = false;
  return {
    server,
    port,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
