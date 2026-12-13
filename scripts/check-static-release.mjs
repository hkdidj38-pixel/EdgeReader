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

const dataset = readJson("apify/.actor/dataset_schema.json");
for (const field of ["schemaVersion", "index", "requestedUrl", "finalUrl", "status", "markdown", "metadata", "actions", "limitations", "truncated", "error"]) {
  check(`dataset schema has ${field}`, field in (dataset.properties ?? {}));
}

const dockerfile = readFileSync(root + "apify/Dockerfile", "utf8");
check("Dockerfile has runtime-static stage", /^FROM .* AS runtime-static$/m.test(dockerfile));
const staticStage = dockerfile.split(/FROM .* AS runtime-static/)[1]?.split(/\nFROM /)[0] ?? "";
check("static stage does not copy browser binary", !/edgereader-browser/.test(staticStage));
check("static stage does not install fontconfig", !/fontconfig/.test(staticStage));
check("full runtime stage installs bridge binary", /COPY --from=rust-builder .*edgereader-browser/.test(dockerfile));
// The default (last) stage is what the Apify platform builds: it must be
// the static-only image. The browser `runtime` stage above it is an
// explicit, non-default CI/test target only.
const fromStages = [...dockerfile.matchAll(/^FROM .* AS (\S+)$/gm)].map((m) => m[1]);
check("last Dockerfile stage is runtime-static (platform default)", fromStages[fromStages.length - 1] === "runtime-static");

// Production entry path (main -> router/server) must not import the
// retained experimental browser/hybrid or removed KV durable modules.
// Those modules remain only as test-covered, non-production code.
for (const rel of ["apify/src/main.ts", "apify/src/router.ts", "apify/src/server.ts"]) {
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
