/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Hybrid Actor entrypoint (build profile runtime-hybrid).
 *
 * Same two execution interfaces as the static entrypoint (BATCH + SERVER,
 * shared lifecycle via server-lifecycle.ts) with hybrid additions:
 *
 * - Input accepts mode "static" | "hybrid" (default "hybrid").
 * - Browser configuration is validated ONCE at startup
 *   (validateHybridConfig: enabled, binary, allowlist, isolation and
 *   containment probe); invalid
 *   configuration fails the run instead of degrading silently.
 * - BATCH runs runHybridBatch (static-first with bounded browser
 *   fallback), one Dataset item per input URL, same streaming/time-budget
 *   contract as the static profile.
 * - SERVER serves the shared REST+MCP app with the server-controlled
 *   browser fallback injected (never from request input).
 *
 * This file must not be imported by main.ts: each entrypoint carries its
 * own direct-execution guard, and bundling both together would fire both.
 */

import { pathToFileURL } from "node:url";
import { Actor } from "apify";
import { ActorInputError, createDefaultRouterDeps } from "./router";
import { createBrowserFallback } from "./browser-fallback";
import { browserContainmentHealthy } from "./browser-adapter";
import { HybridConfigError, validateHybridConfig, validateHybridInput } from "./hybrid-entry";
import { runHybridBatch } from "./hybrid-router";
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
  const input = validateHybridInput(rawInput ?? {});
  const gate = await validateHybridConfig(process.env);
  const dataset = await Actor.openDataset();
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
  // Startup validation applies to server mode too: a hybrid server with an
  // invalid browser configuration must not come up degraded. The fallback
  // is server-controlled (built from validated env + shared deps) and is
  // never derivable from request input.
  const gate = await validateHybridConfig(process.env);
  await runServerMode({
    extraEnv: {
      browserFallback: createBrowserFallback({ ...createDefaultRouterDeps(), browserGate: gate }),
      // Report the profile actually in force; never claim strict cgroup
      // containment for the experimental hosted-container profile.
      hybridIsolation: gate.isolation.mode === "hosted-container" ? "hosted-container" : "cgroup_v2",
      hybridReady: browserContainmentHealthy,
    },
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
    if (err instanceof HybridConfigError) {
      console.error(JSON.stringify({ event: "hybrid-config-invalid", reason: "invalid-configuration" }));
      await Actor.fail("Hybrid configuration invalid.");
      return;
    }
    console.error(JSON.stringify({ event: "actor-run-failed", failure: err instanceof ActorInputError ? "invalid-input" : "internal" }));
    await Actor.fail("Actor run failed.");
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
