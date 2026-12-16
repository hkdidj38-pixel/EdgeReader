# Proposal

## Why

Phase 1 and Phase 2 of the Supported Rust Hybrid Runtime mission delivered the OxiBrowser
bridge, the static-first hybrid router, browser adapter gating, and the static release
contract. What remains is the supported-runtime work: proving and enforcing cgroup v2
resource isolation (Gate 1), connecting `runHybridBatch` to a dedicated hybrid Actor
entrypoint (Phase 3), exposing the static-first browser fallback through the shared
document pipeline for REST and MCP (Phase 4), verifying every browser network request
path end to end (Phase 5), shipping two independently buildable runtime profiles
(Phase 6), running the full verification matrix (Phase 7), and publishing five
dependency-ordered draft PRs with evidence (Phase 8). Without these steps the hybrid
path exists only as research: the Actor still rejects non-static input, REST/MCP never
reach the browser, and there is no measured proof that a browser memory explosion
cannot take the Node.js service down with it.

## What Changes

- Gate 1: verify cgroup v2 `memory.max` enforcement in a real Linux environment,
  add browser-process descendant cleanup and cgroup lifecycle cleanup (exit, timeout,
  cancellation, crash), make hybrid execution fail closed when strict isolation is
  unavailable, and restrict RSS-only execution to explicitly configured experimental
  fixture tests.
- Phase 3: a dedicated hybrid Actor entrypoint that runs `runHybridBatch` sequentially,
  keeps the static entrypoint unchanged, validates browser configuration at startup and
  rejects invalid hybrid configuration, and returns exactly one structured result per
  input URL into the Dataset.
- Phase 4: browser fallback wired into the shared document pipeline (`openUrl` and the
  MCP `edge_open` path) behind the existing gate: static first, browser only after a
  successful static extraction with `LOW_CONFIDENCE`, never after a security denial,
  static result returned when browser execution fails, plus accurate hybrid capability
  reporting — while preserving authentication, rate limits, snapshot ownership,
  expiration, and the existing REST/MCP contracts.
- Phase 5: verification coverage for every browser network request path — pre-TLS
  request mediation, connection-time IP validation, robots enforcement on redirects
  and subresources, denial of unknown origins, credential restrictions — with
  arbitrary-destination execution staying disabled until all security gates pass.
  No Chromium, Playwright, or Puppeteer is introduced.
- Phase 6: two buildable profiles — `runtime-static` (default, Node 24) and
  `runtime-hybrid` (Node 24 + Rust OxiBrowser) — with pinned dependencies, locked
  Rust builds, non-root execution, and measured memory consumption that does not
  assume 256 MiB supports every hybrid workload.
- Phase 7: full verification — root, security, Apify, and Rust test suites, integration
  tests against the actual Rust binary, adversarial container tests, memory containment
  and process cleanup checks, static image exclusion checks, and a repeat of the
  controlled 100-attempt benchmark compared against the prior baseline.
- Phase 8: five dependency-ordered draft PRs (`fix/browser-lifecycle`,
  `feat/browser-resource-isolation`, `feat/hybrid-actor-runtime`,
  `feat/hybrid-rest-mcp`, `feat/hybrid-release-packaging`) with evidence, no auto-merge.

## Capabilities

### New Capabilities

- `browser-resource-isolation`: cgroup v2 memory containment for browser processes —
  enforced `memory.max`, descendant cleanup, lifecycle cleanup, fail-closed gating,
  and RSS-only experimental fixture mode.
- `hybrid-actor-runtime`: the supported hybrid Actor entrypoint — explicit static and
  hybrid execution profiles, startup configuration validation, sequential batch
  execution, one structured result per URL.
- `hybrid-read-fallback`: static-first browser fallback in the shared document pipeline
  for REST and MCP reads — LOW_CONFIDENCE-only escalation, no fallback after security
  denial, static result on browser failure, accurate capability reporting.
- `hybrid-runtime-packaging`: the two buildable runtime profiles and their release
  contract — static image exclusion of browser code, hybrid image content, non-root
  execution, pinned and locked builds.

### Modified Capabilities

(none — Phase 1/2 capabilities are preserved unchanged; the static entrypoint and
static release contract stay byte-for-byte in force)

## Impact

- Affected code: `apify/src/main.ts`, `apify/src/hybrid-router.ts`,
  `apify/src/browser-adapter.ts`, `apify/src/router.ts` (hybrid profile validation),
  `src/core/pipeline.ts`, `src/routes/open.ts`, `src/routes/capabilities.ts`,
  `src/mcp/server.ts`, `apify/Dockerfile`, `.github/workflows/*`.
- Contracts: REST `/v1/open` and MCP `edge_open` request/response shapes are preserved;
  static `input_schema.json` enum `["static"]` stays exactly `["static"]` for the static
  profile; hybrid profile validation happens at the hybrid entrypoint.
- Security: arbitrary-destination browser execution stays disabled until all gates
  pass; no silent downgrade of the security boundary; no new browser engine dependency.
- Release: `runtime-static` remains the default Docker target; `runtime-hybrid` is
  opt-in.
