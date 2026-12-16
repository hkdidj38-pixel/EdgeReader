/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Shared Actor SERVER-mode lifecycle for both build
 * profiles (static entrypoint and hybrid entrypoint). Extracted from
 * main.ts so the hybrid entrypoint reuses the exact same signal handling,
 * SQLite storage setup, cleanup timer, and sanitized failure reporting
 * without importing main.ts (whose direct-execution guard must stay
 * exclusive to the static bundle).
 *
 * This module must never import the browser adapter or cgroup modules:
 * the static release check forbids browser references in the static entry
 * graph, and the hybrid-only wiring arrives via `extraEnv` injection.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Actor } from "apify";
import type { Env } from "../../src/config";
import { ActorInputError } from "./router";
import {
  buildNodeEnv,
  cleanupIntervalFromEnv,
  resolveStorageDir,
  type StartedServer,
  startCleanupTimer,
  startEdgeReaderServer,
} from "./server";
import { SqliteSnapshotStore } from "./sqlite-store";

/** Actor failure message that never leaks internal error detail. */
export function sanitizedMessage(err: unknown): string {
  if (err instanceof ActorInputError) return err.message;
  const name = (err as { name?: unknown })?.name;
  const code = (err as { code?: unknown })?.code;
  if (name === "ActorInputError" && code === "NOT_FOUND") return "Actor input not found.";
  if (typeof code === "string" && code !== "") return `Actor run failed (${code}).`;
  return "Actor run failed.";
}

export interface RunServerModeOptions {
  /**
   * Profile-specific environment (e.g. the hybrid entrypoint injects the
   * server-controlled browser fallback and isolation reporting). Merged
   * OVER the built Node environment.
   */
  extraEnv?: Partial<Env>;
}

/**
 * Run the shared REST+MCP server until SIGTERM/SIGINT (or platform idle
 * termination). Signal handlers register BEFORE listen; a second signal
 * forces immediate shutdown.
 */
export async function runServerMode(options: RunServerModeOptions = {}): Promise<void> {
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
  const env: Env = { ...buildNodeEnv({ store }), ...options.extraEnv };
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
