// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
// Static release configuration check (S6-A): validates the Apify Actor
// packaging contract for the static release candidate. Pure file checks —
// no network, no credentials. Exit 1 with a message per failed assertion.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const failures = [];
const check = (name, ok) => {
  if (!ok) failures.push(name);
};

const readJson = (rel) => JSON.parse(readFileSync(root + rel, "utf8"));

const actor = readJson("apify/.actor/actor.json");
check("actorSpecification is 1", actor.actorSpecification === 1);
check("actor name", actor.name === "edgereader-static");
check("actor version shape", /^\d+\.\d+$/.test(actor.version ?? ""));
check("memory locked at 256 MiB", actor.defaultMemoryMbytes === 256 && actor.minMemoryMbytes === 256 && actor.maxMemoryMbytes === 256);
check("dockerContextDir is repo root (..)", actor.dockerContextDir === "..");
check("dockerfile points at apify/Dockerfile", actor.dockerfile === "../Dockerfile");
check("dataset schema linked", actor.storages?.dataset === "./dataset_schema.json");
check("no gate env forced on", actor.environmentVariables?.EDGEREADER_BROWSER_ENABLED === undefined);

check("server interface enabled (usesStandbyMode)", actor.usesStandbyMode === true);
check("webServerMcpPath is /mcp", actor.webServerMcpPath === "/mcp");

const input = readJson("apify/.actor/input_schema.json");
check("input additionalProperties false", input.additionalProperties === false);
check("input urls bounded 1..100", input.properties?.urls?.minItems === 1 && input.properties?.urls?.maxItems === 100);
check("input mode enum static", JSON.stringify(input.properties?.mode?.enum) === JSON.stringify(["static"]));

// Hybrid profile packaging (Phase 6): a SEPARATE actor dir with the
// hybrid input contract; the static profile above stays byte-identical.
const hybridActor = readJson("apify/.actor-hybrid/actor.json");
check("hybrid actorSpecification is 1", hybridActor.actorSpecification === 1);
check("hybrid actor name", hybridActor.name === "edgereader-hybrid");
check("hybrid actor version shape", /^\d+\.\d+$/.test(hybridActor.version ?? ""));
check(
  "hybrid memory bounds ordered (measured default within min..max)",
  hybridActor.minMemoryMbytes <= hybridActor.defaultMemoryMbytes &&
    hybridActor.defaultMemoryMbytes <= hybridActor.maxMemoryMbytes,
);
check("hybrid dockerContextDir is repo root (..)", hybridActor.dockerContextDir === "..");
check("hybrid Actor uses its explicit Dockerfile", hybridActor.dockerfile === "../Dockerfile.hybrid");
check("hybrid dataset schema linked", hybridActor.storages?.dataset === "./dataset_schema.json");
check("no gate env forced on (hybrid)", hybridActor.environmentVariables?.EDGEREADER_BROWSER_ENABLED === undefined);
check("hybrid server interface enabled", hybridActor.usesStandbyMode === true);
const hybridInput = readJson("apify/.actor-hybrid/input_schema.json");
check("hybrid input additionalProperties false", hybridInput.additionalProperties === false);
check("hybrid input urls bounded 1..100", hybridInput.properties?.urls?.minItems === 1 && hybridInput.properties?.urls?.maxItems === 100);
check(
  "hybrid input mode enum static+hybrid with default hybrid",
  JSON.stringify(hybridInput.properties?.mode?.enum) === JSON.stringify(["static", "hybrid"]) &&
    hybridInput.properties?.mode?.default === "hybrid",
);

const dataset = readJson("apify/.actor/dataset_schema.json");
for (const field of ["schemaVersion", "index", "requestedUrl", "finalUrl", "status", "markdown", "metadata", "actions", "limitations", "truncated", "error"]) {
  check(`dataset schema has ${field}`, field in (dataset.properties ?? {}));
}

const dockerfile = readFileSync(root + "apify/Dockerfile", "utf8");
check("Dockerfile has runtime-static stage", /^FROM .* AS runtime-static$/m.test(dockerfile));
const stripComments = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
const staticStage = stripComments(dockerfile.split(/FROM .* AS runtime-static/)[1]?.split(/\nFROM /)[0] ?? "");
check("static stage does not copy browser binary", !/edgereader-browser/.test(staticStage));
check("static stage does not install fontconfig", !/fontconfig/.test(staticStage));
check("static stage does not ship the hybrid entrypoint", !/main-hybrid/.test(staticStage));
check("static stage copies only the static bundle", /apify\/dist\/main\.js/.test(staticStage) && !/apify\/dist \./.test(staticStage));
check("full runtime stage installs bridge binary", /COPY --from=rust-builder .*edgereader-browser/.test(dockerfile));
check("Dockerfile has runtime-hybrid stage", /^FROM .* AS runtime-hybrid$/m.test(dockerfile));
const hybridStage = stripComments(dockerfile.split(/FROM .* AS runtime-hybrid/)[1]?.split(/\nFROM /)[0] ?? "");
check("hybrid stage installs bridge binary", /edgereader-browser/.test(hybridStage));
check("hybrid stage ships the hybrid actor profile", /\.actor-hybrid/.test(hybridStage));
check("hybrid stage CMD is the hybrid entrypoint", /CMD \["node", "dist\/main-hybrid\.js"\]/.test(hybridStage));
check("builder builds both bundles", /run build && npm --prefix apify run build:hybrid/.test(dockerfile));
// The default (last) stage is what the Apify platform builds: it must be
// the static-only image. The browser `runtime-hybrid` stage above it is
// an explicit, non-default CI/test target only.
const fromStages = [...dockerfile.matchAll(/^FROM .* AS (\S+)$/gm)].map((m) => m[1]);
check("last Dockerfile stage is runtime-static (platform default)", fromStages[fromStages.length - 1] === "runtime-static");

// Production entry path (main -> router/server) must not import the
// retained experimental browser/hybrid or removed KV durable modules.
// Those modules remain only as test-covered, non-production code.
for (const rel of [
  "apify/src/main.ts",
  "apify/src/router.ts",
  "apify/src/server.ts",
  "apify/src/server-lifecycle.ts",
]) {
  const src = readFileSync(root + rel, "utf8");
  check(`${rel} does not import browser/hybrid/KV modules`, !/browser-adapter|hybrid-router|durable-store|EDGEREADER_BROWSER/.test(src));
}
// When a build exists, the shipped bundle must contain no browser gate
// or KV-store code (the bridge is spawned only by test-covered adapter
// code that esbuild never reaches from main.ts).
if (existsSync(root + "apify/dist/main.js")) {
  const bundle = readFileSync(root + "apify/dist/main.js", "utf8");
  check("bundle has no browser gate env", !/EDGEREADER_BROWSER/.test(bundle));
  check("bundle has no KV store code", !/openKeyValueStore|DurableSnapshotStore/.test(bundle));
  check("bundle rejects non-static mode", /Unsupported execution mode/.test(bundle));
}
check("ACTOR.md exists", existsSync(root + "apify/ACTOR.md"));
check("release contract doc exists", existsSync(root + "docs/release/STATIC-ACTOR.md"));

if (failures.length > 0) {
  console.error(`static release check FAILED (${failures.length}):`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log("static release check: ok");
