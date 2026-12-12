/**
 * Responsibility: Apify Server Actor (standby) HTTP runtime. Serves the one
 * shared Hono app (REST + MCP) over Node.js 24 via @hono/node-server on the
 * Apify-assigned container port, with the pinned Node transport, the 1 MiB
 * Actor fetch profile, SQLite + NAMED-KV durable snapshots (operator sets
 * EDGE_READER_KV_STORE; the per-run default KV store does not persist across
 * runs and is never used here), an hourly expired-snapshot sweeper (the
 * supported replacement for the Worker cron), the platform readiness-probe
 * short-circuit (GET / only), and bounded graceful shutdown.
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
/** Bounds for EDGE_READER_CLEANUP_INTERVAL_MS. The ceiling matters: values
 * above 2^31-1 overflow setInterval (Node clamps to ~1ms), which would turn
 * the hourly sweep into a tight deleteExpired loop. */
export const MIN_CLEANUP_INTERVAL_MS = 1_000;
export const MAX_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function cleanupIntervalFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.EDGE_READER_CLEANUP_INTERVAL_MS;
  if (raw === undefined) return DEFAULT_CLEANUP_INTERVAL_MS;
  const numeric = Number(raw.trim());
  if (!Number.isInteger(numeric) || numeric <= 0) return DEFAULT_CLEANUP_INTERVAL_MS;
  return Math.min(Math.max(numeric, MIN_CLEANUP_INTERVAL_MS), MAX_CLEANUP_INTERVAL_MS);
}

/**
 * Hourly sweeper replacement for the Worker cron trigger. Returns an async
 * stop function: it clears the interval and resolves once any in-flight
 * sweep has settled, so shutdown can close SQLite deterministically instead
 * of racing a pending cleanup.
 */
export function startCleanupTimer(
  store: { deleteExpired(signal?: AbortSignal): Promise<number> },
  intervalMs: number = DEFAULT_CLEANUP_INTERVAL_MS,
): () => Promise<void> {
  const cleanup = new AbortController();
  let inFlight: Promise<void> | null = null;
  const run = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = store
      .deleteExpired(cleanup.signal)
      .then(() => undefined)
      .catch(() => {
        if (!cleanup.signal.aborted) {
          console.error(JSON.stringify({ event: "snapshot-cleanup-failed" }));
        }
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
  void run();
  const bounded = Math.min(Math.max(intervalMs, MIN_CLEANUP_INTERVAL_MS), MAX_CLEANUP_INTERVAL_MS);
  const timer = setInterval(() => {
    void run();
  }, bounded);
  timer.unref();
  return async (): Promise<void> => {
    clearInterval(timer);
    cleanup.abort();
    if (inFlight) await inFlight;
  };
}

/**
 * Resolve the explicitly configured persistent KV store (F2). The Apify
 * SDK's default store is scoped to the current run and does not persist
 * across replacement runs, so cross-run snapshot recovery REQUIRES a named
 * store (name or id) chosen by the operator. Throws when absent/invalid —
 * server mode must fail clearly rather than silently lose durability.
 */
export const KV_STORE_ENV_VAR = "EDGE_READER_KV_STORE";

export function resolveKvStoreIdentifier(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[KV_STORE_ENV_VAR]?.trim() ?? "";
  if (raw === "" || raw.length > 128 || /\s/.test(raw) || [...raw].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
    throw new Error(
      `${KV_STORE_ENV_VAR} is required (named Apify Key-Value Store name or id); ` +
        "the per-run default KV store does not persist across runs",
    );
  }
  return raw;
}

/**
 * Resolve the local SQLite directory: explicit env wins, else the Apify
 * storage dir, else ".". Empty/whitespace values fall through rather than
 * producing a relative-path surprise; NUL bytes fail closed.
 */
export function resolveStorageDir(env: NodeJS.ProcessEnv = process.env): string {
  for (const candidate of [env.EDGE_READER_SQLITE_DIR, env.APIFY_LOCAL_STORAGE_DIR]) {
    const value = candidate?.trim() ?? "";
    if (value === "") continue;
    if (value.includes("\0")) throw new Error("Invalid storage directory (NUL byte).");
    return value;
  }
  return ".";
}

/** Adapt an SDK KeyValueStore (Actor.openKeyValueStore()) to the KvPort. setValue(key, null) deletes. */
export function createApifyKvPort(store: {
  getValue(key: string): Promise<unknown>;
  setValue(key: string, value: unknown): Promise<void>;
  keys(options: { prefix: string }): AsyncIterable<string>;
}): KvPort {
  return {
    get: (key) => store.getValue(key),
    keys: (prefix) => store.keys({ prefix }),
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
 * Socket remote address from the Node adapter bindings: @hono/node-server passes
 * `{ incoming, outgoing }` as the Hono env (its conninfo helper reads
 * `c.env.server ?? c.env`, then `.incoming.socket`). Accept both shapes
 * structurally. There is deliberately NO header fallback: on Node the
 * caller controls headers, so cf-connecting-ip / x-forwarded-for must never
 * influence rate-limit identity (F1). Caveat: a hosted platform proxy may
 * make every socket appear to come from the same platform address; the
 * anonymous per-IP bucket then throttles collectively, while authenticated
 * per-key buckets remain distinct (key is checked first).
 */
export function nodeClientIp(c: Context): string {
  const env = c.env as
    | {
        server?: { incoming?: { socket?: { remoteAddress?: unknown } } };
        incoming?: { socket?: { remoteAddress?: unknown } };
      }
    | undefined;
  const incoming = env?.server?.incoming ?? env?.incoming;
  const addr = incoming?.socket?.remoteAddress;
  return typeof addr === "string" && addr !== "" ? addr : "unknown";
}

/** Apify readiness probe: ONLY `GET /` carrying the platform probe header (F9). */
export function isApifyReadinessProbe(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (!request.headers.get("x-apify-container-server-readiness-probe")) return false;
  try {
    return new URL(request.url).pathname === "/";
  } catch {
    return false;
  }
}

export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

/**
 * Start the HTTP server on `port` (0 = ephemeral, tests). The readiness
 * probe (GET / with x-apify-container-server-readiness-probe) is answered
 * before the app so platform checks never consume auth/rate-limit budget.
 * Any other method/path carrying that header goes through normal app
 * handling (auth included) — the shortcut is probe-only (F9).
 *
 * The Node adapter env ({ incoming, outgoing }) is forwarded into Hono so
 * rate limiting can key on the real socket address (F1); dropping it made
 * the client-IP resolver fall back to caller-controlled headers.
 */
export async function startEdgeReaderServer(options: {
  env: Env;
  port: number;
  hostname?: string;
  /** Bounded drain window on close before connections are forced (tests). */
  shutdownGraceMs?: number;
}): Promise<StartedServer> {
  const pending = new Set<Promise<unknown>>();
  function trackTask<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    return task.finally(() => {
      pending.delete(task);
    });
  }
  const app = createApp(options.env, { clientIpResolver: nodeClientIp, trackTask });
  const listener = getRequestListener(async (request, nodeEnv) => {
    if (isApifyReadinessProbe(request)) {
      return new Response("ok\n", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return trackTask(Promise.resolve(app.fetch(request, nodeEnv)));
  });
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname ?? "0.0.0.0", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  const graceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  let closed = false;
  return {
    server,
    port,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      // Bounded graceful drain: stop accepting, let in-flight requests
      // finish within the grace window, then force-close whatever remains.
      // (closeAllConnections() unconditionally would kill in-flight work.)
      const drained = new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const graceElapsed = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, graceMs);
        timer.unref();
      });
      await Promise.race([drained, graceElapsed]);
      if (timer) clearTimeout(timer);
      await drained;
      // Closing sockets does not cancel application work (including MCP
      // tools that outlive the initial streaming response).
      while (pending.size > 0) await Promise.allSettled(pending);
    },
  };
}
