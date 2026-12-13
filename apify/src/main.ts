/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Apify SDK lifecycle for the EdgeReader Actor with two
 * execution interfaces in ONE codebase (verified against apify SDK v4 and
 * the current Server Actors docs):
 *
 * - BATCH (input interface, metaOrigin != STANDBY): reads and validates the
 *   Actor input, runs the shared static router sequentially, streams
 *   each structured outcome into the default Dataset. Unchanged behavior.
 * - SERVER (server interface, Actor.configuration.metaOrigin === "STANDBY", or
 *   EDGE_READER_MODE=server locally): serves the shared Hono REST+MCP app on
 *   Actor.configuration.containerPort (env ACTOR_WEB_SERVER_PORT) until SIGTERM /
 *   idle termination by the platform. Snapshots use local SQLite; no charging APIs are invoked in either mode.
 *
 * Both modes share the same canonical security and storage interfaces; the
 * extraction engine is not duplicated.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Actor } from "apify";
import { ActorInputError, createDefaultRouterDeps, runStaticBatch, validateActorInput } from "./router";
import {
  buildNodeEnv,
  cleanupIntervalFromEnv,
  resolveExecutionMode,
  resolveStorageDir,
  type StartedServer,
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
  const { processed, skipped } = await runStaticBatch(
    input,
    createDefaultRouterDeps(),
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
  const sqlite = SqliteSnapshotStore.openForServer(join(storageDir, "edgereader.sqlite"));
  // Tokens must never survive a server restart. Keep snapshots local to this
  // single process and explicitly invalidate previously issued POST tokens.
  const store = sqlite;
  const env = buildNodeEnv({ store });
  // Signal handlers are registered BEFORE listen so a signal during
  // startup cannot be missed; a SECOND signal forces immediate shutdown
  // instead of being swallowed behind a wedged drain.
  let started: StartedServer | undefined;
  let stopCleanup: (() => Promise<void>) | undefined;
  const done = new Promise<void>((resolve) => {
    let shuttingDown = false;
    const finish = (): void => {
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
      sqlite.close();
      resolve();
    };
    const shutdown = (): void => {
      if (shuttingDown) {
        finish();
        return;
      }
      shuttingDown = true;
      // Close the listener and wait for the cleanup before closing SQLite.
      void (async () => {
        await Promise.allSettled([
          started?.close() ?? Promise.resolve(),
          stopCleanup?.() ?? Promise.resolve(),
        ]);
        finish();
      })();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  });
  started = await startEdgeReaderServer({ env, port });
  stopCleanup = startCleanupTimer(
    { deleteExpired: () => store.deleteExpired() },
    cleanupIntervalFromEnv(),
  );
  console.log(JSON.stringify({ event: "actor-server-listening", port: started.port }));
  await done;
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
