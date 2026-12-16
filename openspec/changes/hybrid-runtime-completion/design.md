# Design

## Context

Phase 1/2 landed the OxiBrowser bridge (Rust), the `hybrid-router` static-first
fallback logic, the `browser-adapter` spawn/limit/kill layer, and the static release
contract (`check-static-release.mjs` enforces the static entrypoint never references
browser modules). The Actor still runs `runStaticBatch` only; `validateActorInput`
rejects non-static mode; REST `/v1/open` and MCP `edge_open` call `openUrl`, which
never reaches the browser; `capabilitiesRoute` advertises
`javascript_execution/browser_rendering: false`. The adapter monitors RSS via
`/proc/<pid>/status` VmHWM (192 MiB ceiling) but never writes `memory.max`, and
there is no process-group kill or cgroup cleanup. Local environment: Node v22.22.3
(spec target Node 24), no cargo/rustc/docker, no prebuilt bridge binary — Rust and
container evidence must come from CI lanes; cgroup v2 is available and writable
(sudo), so Gate 1 can be verified locally for real.

## Goals / Non-Goals

**Goals:**

- Enforce cgroup v2 `memory.max` on every browser process; fail closed without it.
- Clean up browser process groups and per-attempt cgroups on all termination paths.
- Dedicated hybrid entrypoint running `runHybridBatch` with startup config validation.
- Static-first, LOW_CONFIDENCE-only browser fallback in `openUrl` (REST + MCP).
- Two buildable profiles: `runtime-static` (default) and `runtime-hybrid`.
- Full verification matrix + five dependency-ordered draft PRs with evidence.

**Non-Goals:**

- No Chromium/Playwright/Puppeteer; no new browser engine.
- No change to the static entrypoint, static input schema, or static release contract.
- No arbitrary-destination execution; no silent downgrade of any security boundary.
- No changes to snapshot schema, token paths, or REST/MCP wire contracts.
- No publishing, deployment, or merging of PRs.

## Decisions

1. **Gate 1 enforcement lives in `browser-adapter.ts`** (the only spawn point), not
   in the Rust bridge: the adapter creates a per-attempt cgroup
   (`/sys/fs/cgroup/edgereader-browser/<attempt>`), writes `memory.max`, moves the
   child PID into `cgroup.procs` before releasing it, and removes the directory in a
   `finally`-style cleanup covering exit/timeout/abort/crash. Alternatives rejected:
   (a) enforcing in Rust — the bridge cannot reliably contain itself before its own
   startup allocations; (b) Docker-level `--memory` only — no per-attempt cleanup
   and no descendant granularity; (c) PR_SET_PDEATHSIG — covers parent death but not
   timeout/abort paths or cgroup removal.
2. **Fail-closed gate**: `browserGateFromEnv` (or a wrapper used at hybrid startup)
   returns "unavailable" when cgroup v2 cannot be established, and the hybrid
   entrypoint rejects startup. RSS-only mode requires an explicit experimental env
   marker (`EDGEREADER_BROWSER_RSS_ONLY=1` plus fixture marker) and is used only in
   dedicated fixture tests — never as an automatic fallback.
3. **Hybrid entrypoint = new file** (`apify/src/main-hybrid.ts` or a `mode` branch in
   `main.ts` selected by input/env) that validates config then calls `runHybridBatch`.
   Static `main.ts` path stays byte-identical in behavior; `check-static-release.mjs`
   keeps asserting the static bundle has no browser references.
4. **Fallback hook point is `openUrl`** in `src/core/pipeline.ts` — it already serves
   both `routes/open.ts` and MCP `edge_open`. After `processDocument` returns with
   `LOW_CONFIDENCE` and no security denial, call a new `tryBrowserFallback` that
   reuses `buildRobotsSnapshot`/`attemptBrowserRender`-style logic; on any browser
   failure, return the static snapshot unchanged. `edge_act`/`routes/act.ts`
   (`processDocument` direct) are intentionally out of scope for fallback (writes
   stay static) — capabilities report must reflect exactly this.
5. **Capability info** in `routes/capabilities.ts` gains a `hybrid` block computed
   from the same gate/isolation state the pipeline uses, keeping
   `javascript_execution/browser_rendering` accurate per profile.
6. **Phase 6 naming**: rename the Docker stage `runtime` → `runtime-hybrid` and
   update `verify.yml:105`, `experimental-hybrid-container.yml`, and
   `check-static-release.mjs` (last stage must remain `runtime-static`). Rationale:
   the mission mandates explicit profile names; renaming a stage is mechanical and
   the static contract (last stage, no browser in static) is preserved.
7. **PR stacking**: five branches stacked in dependency order
   (`fix/browser-lifecycle` → `feat/browser-resource-isolation` →
   `feat/hybrid-actor-runtime` → `feat/hybrid-rest-mcp` →
   `feat/hybrid-release-packaging`), each opened as a draft with its evidence in the
   body, no auto-merge.

## Risks / Trade-offs

- **No local Rust/Docker**: Phase 6/7 binary and container evidence is CI-only;
  mitigated by reusing existing CI lanes and recording exactly what ran where.
- **cgroup write access in production containers**: Apify's runtime may not grant
  cgroup write; mitigated by fail-closed gating (hybrid disabled, static unaffected)
  — hybrid stays an opt-in profile for hosts that provide isolation.
- **Stage rename churn**: touching Dockerfile stage names requires coordinated
  workflow edits; mitigated by `check-static-release.mjs` asserting the final
  invariants (last stage static, no browser in static).
- **Fallback latency**: LOW_CONFIDENCE URLs pay bridge startup; acceptable because
  it only affects pages the static extractor already flagged as weak, and the
  static result is always the fallback-of-the-fallback.
