/**
 * Responsibility: Apify SDK lifecycle for the EdgeReader Actor with two
 * execution interfaces in ONE codebase (verified against apify SDK v4 and
 * the current Server Actors docs):
 *
 * - BATCH (input interface, metaOrigin != STANDBY): reads and validates the
 *   Actor input, runs the shared static/hybrid router sequentially, streams
 *   each structured outcome into the default Dataset. Unchanged behavior.
 * - SERVER (server interface, Actor.configuration.metaOrigin === "STANDBY", or
 *   EDGE_READER_MODE=server locally): serves the shared Hono REST+MCP app on
 *   Actor.configuration.containerPort (env ACTOR_WEB_SERVER_PORT) until SIGTERM /
 *   idle termination by the platform. Snapshots are durable via the
 *   SQLite+KV store; no charging APIs are invoked in either mode.
 *
 * Both modes share the same canonical security and storage interfaces; the
 * extraction engine is not duplicated.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Actor } from "apify";
import { browserGateFromEnv } from "./browser-adapter";
import { DurableSnapshotStore } from "./durable-store";
import { runHybridBatch } from "./hybrid-router";
import { ActorInputError, createDefaultRouterDeps, validateActorInput } from "./router";
import {
  buildNodeEnv,
  cleanupIntervalFromEnv,
  createApifyKvPort,
  KV_STORE_ENV_VAR,
  resolveExecutionMode,
  resolveKvStoreIdentifier,
  resolveStorageDir,
  startCleanupTimer,
  startEdgeReaderServer,
} from "./server";
import { SqliteSnapshotStore } from "./sqlite-store";

function sanitizedMessage(err: unknown): string {
  if (err instanceof ActorInputError) return err.message;
  const name = (err as { name?: unknown })?.name;
  const code = (err as { code?: unknown })?.code;
  if (name === "ActorInputError" && code === "NOT_FOUND") return "Actor input not found.";
  if (typeof code === "string" && code !== "") return `Actor run failed (${code}).`;
  return "Actor run failed.";
}

async function runBatch(): Promise<void> {
  let rawInput: unknown;
  try {
    rawInput = await Actor.getInput();
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === "NOT_FOUND") throw new ActorInputError("Actor input not found.");
    throw err;
  }
  const input = validateActorInput(rawInput ?? {});
  const dataset = await Actor.openDataset();
  const gate = input.mode === "hybrid" ? browserGateFromEnv() : null;
  const { processed, skipped } = await runHybridBatch(
    input,
    { ...createDefaultRouterDeps(), browserGate: gate },
    async (item) => {
      await dataset.pushData(item);
    },
  );
  console.log(JSON.stringify({ event: "actor-batch-complete", processed, skipped }));
}

async function runServer(): Promise<void> {
  // SDK v4: Actor.configuration exposes containerPort (env ACTOR_WEB_SERVER_PORT, default 4321).
  const port = Number(Actor.configuration.containerPort);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Invalid container port.");
  }
  const storageDir = resolveStorageDir();
  mkdirSync(storageDir, { recursive: true });
  const sqlite = SqliteSnapshotStore.open(join(storageDir, "edgereader.sqlite"));
  // Cross-run durability REQUIRES the operator-configured named KV store:
  // Actor.openKeyValueStore() with no argument returns the per-run default
  // store, which is discarded with the run and silently breaks restart
  // recovery. Fail clearly (naming the variable, never values) when absent.
  let kvStoreIdentifier: string;
  try {
    kvStoreIdentifier = resolveKvStoreIdentifier();
  } catch {
    console.error(
      JSON.stringify({
        event: "actor-server-config-error",
        message: `${KV_STORE_ENV_VAR} is required (named Apify Key-Value Store name or id).`,
      }),
    );
    sqlite.close();
    throw new Error("Server mode requires a persistent KV store configuration.");
  }
  const kvStore = await Actor.openKeyValueStore(kvStoreIdentifier);
  const store = new DurableSnapshotStore(sqlite, createApifyKvPort(kvStore));
  const env = buildNodeEnv({ store });
  const started = await startEdgeReaderServer({ env, port });
  const stopCleanup = startCleanupTimer(store, cleanupIntervalFromEnv());
  console.log(JSON.stringify({ event: "actor-server-listening", port: started.port }));
  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Close the listener immediately and cancel the sweep between KV calls.
      // Wait for both application work and the current KV operation before SQLite.
      void (async () => {
        await Promise.allSettled([started.close(), stopCleanup()]);
        process.off("SIGTERM", shutdown);
        process.off("SIGINT", shutdown);
        sqlite.close();
        resolve();
      })();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  });
}

export async function main(): Promise<void> {
  await Actor.init();
  try {
    const mode = resolveExecutionMode(Actor.configuration.metaOrigin);
    if (mode === "server") {
      await runServer();
      await Actor.exit();
    } else {
      await runBatch();
      await Actor.exit();
    }

  } catch (err) {
    console.error(JSON.stringify({ event: "actor-run-failed", message: sanitizedMessage(err) }));
    await Actor.fail("Actor run failed.");
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
