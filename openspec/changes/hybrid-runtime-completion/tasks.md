# Tasks

## 1. Gate 1 — Resource isolation verification and enforcement

- [ ] 1.1 Verify cgroup v2 availability and `memory.max` enforcement in the real Linux
      environment (write a limit, allocate past it, confirm OOM kill of the allocating
      process only).
- [ ] 1.2 Add browser-process descendant cleanup (kill the whole process group on
      completion, timeout, cancellation, and crash; reap zombies).
- [ ] 1.3 Add cgroup cleanup after normal exit, timeout, cancellation, and crash
      (remove per-attempt cgroups; verify no leaked directories after each path).
- [ ] 1.4 Verify the Node.js service survives browser memory exhaustion (browser OOM
      must not take down the Node process; batch continues or fails with a structured
      per-URL result).
- [ ] 1.5 Make hybrid execution fail closed when strict isolation is unavailable:
      gate refuses to enable, hybrid entrypoint rejects startup, no silent RSS-only
      downgrade.
- [ ] 1.6 Restrict RSS-only execution to explicitly configured experimental fixture
      tests only (env gate + test marker; documented as non-production).
- [ ] 1.7 Add automated tests covering 1.1–1.6; run them and record actual counts
      (never report skipped as passed).

## 2. Phase 3 — Hybrid Actor entrypoint

- [ ] 2.1 Add a dedicated hybrid entrypoint (`main` for the hybrid profile) that calls
      `runHybridBatch`, leaving the static entrypoint unchanged.
- [ ] 2.2 Validate browser configuration at startup (gate env, isolation mode,
      allowlist/pinned requirements); reject invalid hybrid configuration with a clear
      startup error before any URL is processed.
- [ ] 2.3 Keep execution profiles explicit: static profile never starts the browser;
      hybrid profile requires the browser gate to be enabled and valid.
- [ ] 2.4 Preserve sequential batch execution and Dataset output; exactly one
      structured result per input URL (ok / no-content / error, never a batch abort).
- [ ] 2.5 Keep static `input_schema.json` enum `["static"]` and the static-release
      checks green; hybrid mode validation lives in code at the hybrid entrypoint.
- [ ] 2.6 Add tests: hybrid entrypoint happy path, invalid-config startup rejection,
      static entrypoint unchanged behavior; record counts.

## 3. Phase 4 — REST and MCP browser fallback

- [ ] 3.1 Wire browser fallback into the shared document pipeline behind the existing
      gate: static extraction first, browser only after successful static extraction
      with `LOW_CONFIDENCE`.
- [ ] 3.2 Never start the browser after a security denial (SSRF, robots, egress,
      single-label) — denial results are returned unchanged.
- [ ] 3.3 If browser execution fails or times out, return the static result (with the
      existing limitation marker semantics preserved).
- [ ] 3.4 Preserve authentication, rate limits, snapshot ownership, expiration, and
      authorization rules on the fallback path (no new snapshot store or token path).
- [ ] 3.5 Preserve existing REST `/v1/open` and MCP `edge_open` contracts (request and
      response shapes unchanged).
- [ ] 3.6 Expose accurate hybrid capability information in `/v1/capabilities` (hybrid
      availability reflects gate + isolation state, not just env presence).
- [ ] 3.7 Add tests: fallback triggered only on LOW_CONFIDENCE, static preferred on
      success, security denial never escalates, browser failure returns static,
      capability reporting; record counts.

## 4. Phase 5 — Network security verification

- [ ] 4.1 Verify pre-TLS request mediation: all bridge navigation/subresource requests
      traverse the enforcing proxy before TLS; direct connections fail.
- [ ] 4.2 Verify connection-time IP validation on every proxy CONNECT (DNS-rebinding
      and post-resolution escapes covered by tests).
- [ ] 4.3 Verify robots enforcement on redirects and subresources (redirect to
      disallowed host denied; subresource fetches subject to the same policy).
- [ ] 4.4 Verify unknown origins are denied (no allowlist/pin match → POLICY_DENIED)
      and credential restrictions hold (no credential forwarding to non-matching hosts).
- [ ] 4.5 Verify arbitrary-destination execution remains disabled until all security
      gates pass (default-off, fail-closed checks).
- [ ] 4.6 Confirm no Chromium, Playwright, or Puppeteer dependency was introduced
      (dependency audit across root + apify manifests and lockfiles).
- [ ] 4.7 Run the full adversarial security test suites; record actual counts with
      skips identified.

## 5. Phase 6 — Runtime packaging

- [ ] 5.1 Ensure `runtime-static` (Node 24, default target) builds cleanly and
      excludes browser code, binaries, and system libraries (static-release check).
- [ ] 5.2 Ensure `runtime-hybrid` (Node 24 + Rust OxiBrowser) builds as an
      independently buildable opt-in target with pinned dependencies and locked Rust
      builds (`--locked`).
- [ ] 5.3 Keep both profiles non-root (`USER node`) and memory-limited per policy.
- [ ] 5.4 Measure actual memory consumption of the hybrid profile (container memory
      observations at the workload sizes we support); do not assume 256 MiB suffices —
      record measured numbers and set/confirm the documented limit.
- [ ] 5.5 Update Dockerfile stage naming/references so the two profiles are explicit
      (`runtime-static`, `runtime-hybrid`) and any workflow references stay consistent.
- [ ] 5.6 Add/adjust packaging tests (stage content, exclusion, non-root); record
      counts.

## 6. Phase 7 — Full verification

- [ ] 6.1 Run root test suite; record file/test/pass/fail/skip counts.
- [ ] 6.2 Run security test suite; record counts.
- [ ] 6.3 Run Apify test suite; record counts with skips identified.
- [ ] 6.4 Build the actual Rust bridge binary and run its tests plus the real-binary
      integration tests (or record as CI-only evidence if the local environment cannot
      build Rust — never fabricate results).
- [ ] 6.5 Run adversarial container tests (static image exclusion, non-root, memory
      policy, bridge policy-denied behavior).
- [ ] 6.6 Verify memory containment and process cleanup end to end (Gate 1 evidence
      re-run in final configuration).
- [ ] 6.7 Repeat the controlled 100-attempt browser benchmark; compare latency, memory,
      binary size, and outcome distribution against the prior baseline
      (ok 70 / RESOURCE_LIMIT 10 / NAVIGATION_FAILED 10 / TIMEOUT 10; ok p50 72 ms,
      p95 110 ms; bridge peak 197.4 MiB).
- [ ] 6.8 Run lint, typecheck, and build scripts; record results.

## 7. Phase 8 — Draft PRs

- [ ] 7.1 Create branch `fix/browser-lifecycle` with the lifecycle/cleanup fixes;
      open draft PR with evidence.
- [ ] 7.2 Create branch `feat/browser-resource-isolation` on top; open draft PR with
      Gate 1 evidence.
- [ ] 7.3 Create branch `feat/hybrid-actor-runtime` on top; open draft PR with Phase 3
      evidence.
- [ ] 7.4 Create branch `feat/hybrid-rest-mcp` on top; open draft PR with Phase 4
      evidence.
- [ ] 7.5 Create branch `feat/hybrid-release-packaging` on top; open draft PR with
      Phase 6 evidence.
- [ ] 7.6 Verify all five PRs are drafts, dependency-ordered, no auto-merge; record
      PR numbers and URLs.
