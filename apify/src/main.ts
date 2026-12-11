/**
 * Responsibility: Apify SDK lifecycle for the static EdgeReader Actor. Reads and
 * validates input, runs the shared static router sequentially, streams each
 * structured outcome into the default dataset, and shuts down cleanly. No
 * charging APIs are invoked (unmetered); no token is required locally. SDK
 * lifecycle stays separate from extraction/network policy (router.ts).
 */

import { pathToFileURL } from "node:url";
import { Actor } from "apify";
import { browserGateFromEnv } from "./browser-adapter";
import { runHybridBatch } from "./hybrid-router";
import { ActorInputError, createDefaultRouterDeps, validateActorInput } from "./router";

function sanitizedMessage(err: unknown): string {
  if (err instanceof ActorInputError) return err.message;
  const name = (err as { name?: unknown })?.name;
  const code = (err as { code?: unknown })?.code;
  if (name === "ActorInputError" && code === "NOT_FOUND") return "Actor input not found.";
  if (typeof code === "string" && code !== "") return `Actor run failed (${code}).`;
  return "Actor run failed.";
}

export async function main(): Promise<void> {
  await Actor.init();
  try {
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
    const { processed } = await runHybridBatch(
      input,
      { ...createDefaultRouterDeps(), browserGate: gate },
      async (item) => {
        await dataset.pushData(item);
      },
    );
    console.log(JSON.stringify({ event: "actor-batch-complete", processed }));
  } catch (err) {
    console.error(JSON.stringify({ event: "actor-run-failed", message: sanitizedMessage(err) }));
    await Actor.fail("Actor run failed.");
    return;
  }
  await Actor.exit();
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main();
}
