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

1. Keep the shared static pipeline and the explicit hybrid entrypoint. The
   default image remains static. The hybrid Dockerfile is generated from the
   canonical Dockerfile and checked in CI.
2. Create a unique cgroup per attempt under an operator-delegated root. Verify
   memory.max, memory.swap.max and memory.oom.group by readback. Require
   cgroup.kill. A trusted launcher joins the cgroup before it execs the bridge.
3. Hold the slot until the child closes and the cgroup is empty and removed.
   On cleanup failure, report the failure and deny later attempts. Never sweep
   other instances' cgroups.
4. Share the robots matcher and request deadline with the static path. Bound
   the serialized robots snapshot in UTF-8 bytes. Require an explicit host
   allowlist and validate addresses at connection time. Deny unknown origins.
5. Report configured and available fallback separately. Unrestricted browser
   execution remains disabled. Keep POST forms off by default.
6. Scan both images and audit the Rust lockfile. Treat unaccepted high and
   critical image findings as failures. Generate SBOMs for both images and
   the dependency sets.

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
