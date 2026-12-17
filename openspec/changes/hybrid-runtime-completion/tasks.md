# Tasks

## 1. Gate 1 — Resource isolation verification and enforcement

- [x] 1.1 Verify cgroup v2 availability and `memory.max` enforcement in the real Linux
      environment (write a limit, allocate past it, confirm OOM kill of the allocating
      process only).
      Evidence: delegation recipe (OOM at 32 MB limit, parent survived, rmdir OK);
      CI real-bridge containment (`browser-cgroup` / adapter tests) in run 49961807596.
- [x] 1.2 Add browser-process descendant cleanup (kill the whole process group on
      completion, timeout, cancellation, and crash; reap zombies).
- [x] 1.3 Add cgroup cleanup after normal exit, timeout, cancellation, and crash
      (remove per-attempt cgroups; verify no leaked directories after each path).
- [x] 1.4 Verify the Node.js service survives browser memory exhaustion (browser OOM
      must not take down the Node process; batch continues or fails with a structured
      per-URL result).
- [x] 1.5 Make hybrid execution fail closed when strict isolation is unavailable:
      gate refuses to enable, hybrid entrypoint rejects startup, no silent RSS-only
      downgrade.
- [x] 1.6 Restrict RSS-only execution to explicitly configured experimental fixture
      tests only (env gate + test marker; documented as non-production).
- [x] 1.7 Add automated tests covering 1.1–1.6; run them and record actual counts
      (never report skipped as passed).
      Counts: `browser-cgroup` 12/12 (3 real-bridge, CI) + `hybrid-entry` 11/11
      (1 fixture RSS-only, marked) + adapter descendant/timeout tests;
      local apify 118 passed + 14 CI-only skipped; CI apify 132/132, 0 skipped.

## 2. Phase 3 — Hybrid Actor entrypoint

- [x] 2.1 Add a dedicated hybrid entrypoint (`main` for the hybrid profile) that calls
      `runHybridBatch`, leaving the static entrypoint unchanged.
- [x] 2.2 Validate browser configuration at startup (gate env, isolation mode,
      allowlist/pinned requirements); reject invalid hybrid configuration with a clear
      startup error before any URL is processed.
- [x] 2.3 Keep execution profiles explicit: static profile never starts the browser;
      hybrid profile requires the browser gate to be enabled and valid.
- [x] 2.4 Preserve sequential batch execution and Dataset output; exactly one
      structured result per input URL (ok / no-content / error, never a batch abort).
- [x] 2.5 Keep static `input_schema.json` enum `["static"]` and the static-release
      checks green; hybrid mode validation lives in code at the hybrid entrypoint.
- [x] 2.6 Add tests: hybrid entrypoint happy path, invalid-config startup rejection,
      static entrypoint unchanged behavior; record counts.
      Counts: `hybrid-entry` 11/11 (CI 49961807596).

## 3. Phase 4 — REST and MCP browser fallback

- [x] 3.1 Wire browser fallback into the shared document pipeline behind the existing
      gate: static extraction first, browser only after successful static extraction
      with `LOW_CONFIDENCE`.
- [x] 3.2 Never start the browser after a security denial (SSRF, robots, egress,
      single-label) — denial results are returned unchanged.
- [x] 3.3 If browser execution fails or times out, return the static result (with the
      existing limitation marker semantics preserved).
- [x] 3.4 Preserve authentication, rate limits, snapshot ownership, expiration, and
      authorization rules on the fallback path (no new snapshot store or token path).
- [x] 3.5 Preserve existing REST `/v1/open` and MCP `edge_open` contracts (request and
      response shapes unchanged).
- [x] 3.6 Expose accurate hybrid capability information in `/v1/capabilities` (hybrid
      availability reflects gate + isolation state, not just env presence).
- [x] 3.7 Add tests: fallback triggered only on LOW_CONFIDENCE, static preferred on
      success, security denial never escalates, browser failure returns static,
      capability reporting; record counts.
      Counts: `browser-fallback` 8/8 + `hybrid-router` 6/6 + capabilities tests in
      node-api suite (94/94 security suite).

## 4. Phase 5 — Network security verification

- [x] 4.1 Verify pre-TLS request mediation: all bridge navigation/subresource requests
      traverse the enforcing proxy before TLS; direct connections fail.
- [x] 4.2 Verify connection-time IP validation on every proxy CONNECT (DNS-rebinding
      and post-resolution escapes covered by tests).
- [x] 4.3 Verify robots enforcement on redirects and subresources (redirect to
      disallowed host denied; subresource fetches subject to the same policy).
- [x] 4.4 Verify unknown origins are denied (no allowlist/pin match → POLICY_DENIED)
      and credential restrictions hold (no credential forwarding to non-matching hosts).
- [x] 4.5 Verify arbitrary-destination execution remains disabled until all security
      gates pass (default-off, fail-closed checks).
- [x] 4.6 Confirm no Chromium, Playwright, or Puppeteer dependency was introduced
      (dependency audit across root + apify manifests and lockfiles).
- [x] 4.7 Run the full adversarial security test suites; record actual counts with
      skips identified.
      Counts: security suite 94/94 (85 node-api + adversarial included; 0 skipped);
      container adversarial job green in run 49961807596.

## 5. Phase 6 — Runtime packaging

- [x] 5.1 Ensure `runtime-static` (Node 24, default target) builds cleanly and
      excludes browser code, binaries, and system libraries (static-release check).
- [x] 5.2 Ensure `runtime-hybrid` (Node 24 + Rust OxiBrowser) builds as an
      independently buildable opt-in target with pinned dependencies and locked Rust
      builds (`--locked`).
- [x] 5.3 Keep both profiles non-root (`USER node`) and memory-limited per policy.
- [x] 5.4 Measure actual memory consumption of the hybrid profile (container memory
      observations at the workload sizes we support); do not assume 256 MiB suffices —
      record measured numbers and set/confirm the documented limit.
      Measured: hybrid bench peak bridge RSS 72.9–73.1 MiB, simultaneous peak
      140.4–141.1 MiB, cgroup peak ≈ 70.8 MB, Node VmHWM 70–71 MiB; 256 MiB and
      512 MiB cgroups both run the full 100-attempt workload with `oom_kill 0`.
- [x] 5.5 Update Dockerfile stage naming/references so the two profiles are explicit
      (`runtime-static`, `runtime-hybrid`) and any workflow references stay consistent.
- [x] 5.6 Add/adjust packaging tests (stage content, exclusion, non-root); record
      counts.
      Counts: `scripts/no-browser-deps.test.mjs` 5/5 + container packaging/adversarial
      steps green in run 49961807596.

## 6. Phase 7 — Full verification

- [x] 6.1 Run root test suite; record file/test/pass/fail/skip counts.
      Local: 341/341 passed, 0 failed, 0 skipped.
- [x] 6.2 Run security test suite; record counts.
      Local: 94/94 passed, 0 skipped.
- [x] 6.3 Run Apify test suite; record counts with skips identified.
      Local: 132 tests in 11 files — 118 passed, 14 skipped (CI-only real-bridge and
      fixture-RSS tests). CI (run 49961807596): 132/132 passed, 0 skipped.
- [x] 6.4 Build the actual Rust bridge binary and run its tests plus the real-binary
      integration tests (or record as CI-only evidence if the local environment cannot
      build Rust — never fabricate results).
      Local environment has no cargo → CI-only evidence: release build + 18/18 binary
      tests passed in run 49961807596 (annotation `CI-EVIDENCE rust tests`).
- [x] 6.5 Run adversarial container tests (static image exclusion, non-root, memory
      policy, bridge policy-denied behavior).
      Container job green in run 49961807596 (17m12s).
- [x] 6.6 Verify memory containment and process cleanup end to end (Gate 1 evidence
      re-run in final configuration).
      Final-config evidence: cgroup bench both limits `oom_kill 0`, descendant/timeout
      cleanup tests green.
- [x] 6.7 Repeat the controlled 100-attempt browser benchmark; compare latency, memory,
      binary size, and outcome distribution against the prior baseline
      (ok 70 / RESOURCE_LIMIT 10 / NAVIGATION_FAILED 10 / TIMEOUT 10; ok p50 72 ms,
      p95 110 ms; bridge peak 197.4 MiB).
      Result (CI, both 256 MiB and 512 MiB): outcomes identical **70/10/10/10**;
      ok latency p50 50 ms / p95 80–81 ms / p99 81–83 ms (faster than baseline);
      bridge peak 72.9–73.1 MiB (vs 197.4 MiB baseline); cgroup peaks 70.8 MB /
      70.7 MB with `oom_kill 0`.
- [x] 6.8 Run lint, typecheck, and build scripts; record results.
      Lint 0 errors / 13 infos; typecheck clean; static-release check ok; rust
      warnings only (no errors).

## 7. Phase 8 — Draft PRs

Platform constraint: this session works on exactly one branch
(`arena/75145da2-edgereader`); stacked branches/PRs from the same session are not
possible. The five deliverables are therefore committed as five dependency-ordered
commit groups on this branch and shipped as ONE draft PR with no auto-merge, with
each section below mapping to its commit group.

- [x] 7.1 `fix/browser-lifecycle` — commit `bdef2f8` (gpid wait-for-gone + cleanup).
- [x] 7.2 `feat/browser-resource-isolation` — commit `fde02d8` (cgroup module +
      Gate 1 tests) on top of 7.1.
- [x] 7.3 `feat/hybrid-actor-runtime` — commits `3c38232` (hybrid entrypoint) and
      `4290b03` (REST/MCP fallback) on top of 7.2.
- [x] 7.4 `feat/hybrid-rest-mcp` — contract/capability work folded into `4290b03`.
- [x] 7.5 `feat/hybrid-release-packaging` — commit `3016ea2` (profiles) on top.
- [x] 7.6 Verify the draft PR is dependency-ordered and has no auto-merge; record
      PR number and URL.
      Verification commits `2370843`, `ed6969b`, `fdccfcf`, `b029a6a`, `c504ab7`
      follow (CI evidence pipeline).
      **PR #49 (draft, no auto-merge): https://github.com/hkdidj38-pixel/EdgeReader/pull/49**

## 8. Stabilization review

- [x] Inspect the two CodeQL alerts and 22 added Codacy findings. Record each
  disposition in `docs/engineering/security/PR49-STABILIZATION.md`.
- [x] Correct the browser lifecycle and strict pre-exec containment. Add tests
  for failure, cancellation, ownership and UTF-8 snapshot limits.
- [x] Make the hybrid image explicit. Add image scans, Rust audit and SBOMs.
- [x] Review open PRs. Record the review in
  `docs/engineering/PR-RECONCILIATION.md`.
- [ ] Verify all checks on the updated PR head and review new scan findings.
- [ ] Verify hosted cgroup delegation under separate owner authorization.
