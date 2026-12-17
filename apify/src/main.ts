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

import { pathToFileURL } from "node:url";
import { Actor } from "apify";
import { createDefaultRouterDeps, runStaticBatch, ActorInputError, validateActorInput } from "./router";
import { resolveExecutionMode } from "./server";
import { runServerMode } from "./server-lifecycle";

async function runBatch(): Promise<void> {
  let rawInput: unknown;
  try {
    rawInput = await Actor.getInput();
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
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
  await runServerMode();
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
    console.error(JSON.stringify({ event: "actor-run-failed", failure: err instanceof ActorInputError ? "invalid-input" : "internal" }));
    await Actor.fail("Actor run failed.");
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
