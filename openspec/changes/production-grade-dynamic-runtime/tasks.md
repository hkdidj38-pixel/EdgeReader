# Tasks and verification map

Status key: `[x]` means the stated audit/documentation activity was performed in this change; it does not mean a production release gate passed. All implementation tasks remain unchecked pending code and evidence.

## Gate 0 — canonical baseline (PARTIAL)

- [x] 0.1 Fetch and record the latest `main` SHA; record active branch/HEAD and identify whether they match. **Evidence:** `evidence/gate-0-baseline.md`; reproducible: `git ls-remote origin refs/heads/main`, `git rev-parse HEAD`, `git branch --show-current`.
- [x] 0.2 Inspect existing OpenSpec schema, metadata and artifact conventions before initializing the named change. **Evidence:** `openspec/config.yaml` and this change; reproducible: `find openspec -maxdepth 5 -type f | sort` on the audited main tree.
- [x] 0.3 Read-only inventory of static/dynamic runtime, browser network paths, Rust bridge/vendor revision, Boa lock, resource controls, REST/MCP/Batch, SQLite/auth/quota, workflows and relevant PRs. **Evidence:** `evidence/gate-0-baseline.md`; reproducible: inspect the named paths and `gh pr list --state all --limit 50` plus `gh pr view 30`.
- [x] 0.4 Record evidence classes and security/hosted gaps without adopting unmerged research claims. **Evidence:** evidence matrix in `evidence/gate-0-baseline.md`; no tests, deployment, or external target probes run.

## Gate 1 — browser transport containment

- [ ] 1.1 Trace each supported outbound path and prove mediation at the shared pre-TLS boundary; disable workers/service workers/unsupported schemes until proven. **Spec:** `browser-network-containment`, Requirements “Every browser-originated network request…” **Verify:** add local-fixture tests for navigation, redirect, scripts, stylesheet, image, font, nested iframe, dynamic import, Fetch, XHR and every enabled worker; assert policy invocation count and zero fixture hits on denial; run `npm --prefix apify test` and `cargo test --locked --manifest-path apify/browser/Cargo.toml`.
- [ ] 1.2 Close canonicalization, scheme/port, IP classifier drift, DNS rebinding, mixed answers, TLS hostname/certificate, redirect and private/metadata address cases. **Spec:** `browser-network-containment`, “Canonical destination…” **Verify:** deterministic injected-DNS and local TLS fixtures; Rust bridge security tests plus TS URL policy vectors; `npm run test:policy && npm run test:security && npm --prefix apify test && cargo test --locked --manifest-path apify/browser/Cargo.toml`.
- [ ] 1.3 Verify method, credential, cross-origin, robots and WebSocket behavior for every resource path. **Spec:** `browser-network-containment`, “Browser methods…” **Verify:** request-capture fixtures assert no forbidden method/credential reaches wire; robots allow/deny/missing-origin vectors match TS/Rust; WebSocket attempt produces zero connections; run Apify browser security tests and bridge tests.
- [ ] 1.4 Implement/verify a hard aggregate per-attempt count/byte/redirect budget across logical requests and reused TLS tunnels; do not rely only on individual response caps or proxy connections. **Spec:** `browser-network-containment`, “Aggregate network budgets…” **Verify:** fixtures for many small requests, repeated HTTPS requests on one tunnel, oversized request/response, redirect chain and cancellation; assert exact bounded upper limit and clean process teardown.
- [ ] 1.5 Verify an independent OS/platform egress boundary in the supported hosted runtime; keep dynamic off if unavailable. **Spec:** `browser-network-containment`, “OS egress containment…” **Verify:** authorized isolated-host test attempts denied destinations with application policy bypass fixture; packet/connection evidence proves zero egress; archive configuration and outputs. No deployment without explicit authorization.

## Gate 2 — JavaScript compatibility

- [ ] 2.1 Add controlled React CSR/hydration, Next.js client navigation, Vue, Angular and Svelte fixtures with expected DOM/text/output snapshots. **Spec:** `javascript-compatibility`, “Supported compatibility…” **Verify:** run fixture matrix against the actual pinned bridge in CI; compare result to checked-in expected output and retain revision-tagged logs.
- [ ] 2.2 Add async/readiness fixture coverage for delayed mutations, Promise/microtasks, timers, Fetch/XHR, modules/imports, Shadow DOM, lazy content, routing and events. **Spec:** `javascript-compatibility`, “Async and DOM behavior…” **Verify:** deterministic local fixture server and one absolute timeout per case; run Apify compatibility suite and `cargo test --locked --manifest-path apify/browser/Cargo.toml`.
- [ ] 2.3 Document supported and unsupported Web APIs; use an isolated independent reference browser only in test infrastructure if correctness comparison requires it. **Spec:** `javascript-compatibility`, “Unsupported API…” **Verify:** generated compatibility matrix links each claim to fixture/test; production dependency/SBOM check confirms no Chromium, Playwright, Puppeteer.
- [ ] 2.4 Verify fresh-context cookie/storage/cache/service-worker isolation. **Spec:** `javascript-compatibility`, “Browser state…” **Verify:** two-request local canary test for cookies, local/session storage, cache and supported worker state; demonstrate request B cannot read request A state; run process lifecycle suite.

## Gate 3 — bounded execution and cleanup

- [ ] 3.1 Enforce and test wall time (10s default), CPU, memory (initial dynamic ceiling <=512 MiB pending benchmark), JS heap where supported, DOM size/depth/mutations, timers/tasks, network and serialization limits. **Spec:** `bounded-browser-execution`, “Hostile JavaScript…” **Verify:** adversarial infinite loop, large allocation, node/depth storm, timer/task storm and output storm fixtures under a controlled cgroup; each returns bounded structured failure and leaves service alive.
- [ ] 3.2 Test cancellation, crash, timeout, OOM, normal exit and shutdown cleanup, descendant termination and cgroup removal. **Spec:** `bounded-browser-execution`, “Process lifecycle…” **Verify:** `npm --prefix apify test` including browser cleanup/cgroup suites, plus container adversarial suite; assert no process/cgroup leak and no slot release before cleanup.
- [ ] 3.3 Verify static 256 MiB target and dynamic memory ceiling using representative workloads before fixing production defaults. **Spec:** `bounded-browser-execution`, “Hostile JavaScript…” **Verify:** reproducible container measurements with pinned config; include worst-case peak RSS, cgroup memory events and failure attribution.

## Gate 4 — unified rendering API

- [ ] 4.1 Validate additive `render`, `timeoutMs`, and `waitUntil` schema/API semantics and legacy defaults across REST, MCP and Batch. **Spec:** `unified-rendering-contract`, “REST, MCP, and Batch…” and “Backward compatibility…” **Verify:** API schema tests and one equivalent request matrix across `/v1/open`, MCP open and Actor batch; old requests retain documented behavior.
- [ ] 4.2 Implement one shared service for `static`, `auto`, `dynamic`, bounded readiness, operator gates and shared post-render extraction. **Spec:** `unified-rendering-contract`, “Rendering output…” **Verify:** all interfaces return equivalent markdown/metadata/action maps/status; static mode proves no spawn; dynamic denial fails closed; rendered HTML uses shared `processDocument` tests.
- [ ] 4.3 Return explicit mode, status, confidence, fallback outcome, structured error and safe execution metrics; never mark failed JS/serialization successful. **Spec:** `unified-rendering-contract`, “Dynamic serialization fails” and “Static fallback retained.” **Verify:** table-driven failure tests for timeout, policy denial, process crash, malformed protocol, serialization error, no improvement and valid static fallback.

## Gate 5 — state and infrastructure

- [ ] 5.1 Document measured deployment topology and compare local SQLite, platform-native durable storage and PostgreSQL for atomicity, expiry, continuity, recovery, operations and cost. **Spec:** `durable-runtime-state`, “Persistence guarantees…” **Verify:** decision record cites actual supported topology and failure/restart experiments; no database is added absent demonstrated need.
- [ ] 5.2 If multi-instance continuity is required, implement/test the smallest durable store migration while preserving snapshot ownership and old schema compatibility. **Spec:** `durable-runtime-state`, “Persistence guarantees…” **Verify:** old-data migration, concurrent atomic authorization consume, expiry, restart/instance replacement, rollback and cross-tenant denial tests.
- [ ] 5.3 Scope quotas accurately; add shared distributed enforcement only if deployment requires it. **Spec:** `durable-runtime-state`, “Distributed quota claims…” **Verify:** concurrent multi-instance tenant-quota test or explicit single-instance deployment limit; document what each limit covers.

## Gate 6 — adversarial security qualification

- [ ] 6.1 Build a local-only adversarial suite for SSRF, DNS rebinding, redirects, canonicalization, private/metadata IPs, unauthorized methods, malformed URLs, size budgets, storage leakage, snapshot auth, prompt boundaries, process cleanup and dependency findings. **Spec:** `browser-network-containment`, `bounded-browser-execution`, `durable-runtime-state`, `dynamic-runtime-qualification`. **Verify:** root and Apify security commands, Rust tests, deterministic fixture test outputs; no unrelated third-party probing.
- [ ] 6.2 Establish the negative security gate: any reproducible critical containment failure blocks the dynamic profile. **Spec:** `dynamic-runtime-qualification`, “Security and compatibility gates…” **Verify:** CI job is required and fails on a deliberate local-fixture bypass regression; do not suppress/relax assertions.

## Gate 7 — performance and reliability

- [ ] 7.1 Benchmark static and dynamic separately with raw samples, cold/warm execution, p50/p95/p99, CPU, memory, transfer, cleanup, success, timeout, failure class and cost. **Spec:** `dynamic-runtime-qualification`, “Benchmarks include failures…” **Verify:** rerunnable benchmark command records hardware/container/dependency revisions and includes failed requests in reliability denominators.
- [ ] 7.2 Run staged soak culminating in 10,000 requests only when resources and explicit paid-infrastructure authorization are available. **Spec:** `dynamic-runtime-qualification`, “Benchmarks include failures…” **Verify:** archived raw results, no orphan process or cross-request state leak, declared confidence intervals and failure classes; otherwise mark BLOCKED, not passed.

## Gate 8 — hosted qualification (BLOCKED pending access/authorization)

- [ ] 8.1 Execute the full Apify hosted validation matrix for binary startup, cgroup/CPU/memory enforcement, egress controls, process isolation, persistence, auth, quotas, cancellation, restart recovery, concurrency, health/readiness, secret isolation and rollback. **Spec:** `dynamic-runtime-qualification`, “Hosted qualification…” **Verify:** operator-authorized deployment run with retained environment identifiers and evidence. CI/local results are insufficient.
- [ ] 8.2 If host permissions cannot provide verified network/resource isolation, propose a separately isolated worker and stop the affected gate pending architecture/owner approval. **Spec:** `dynamic-runtime-qualification`, “Host or authorization capability…” **Verify:** written platform evidence and approved design; no silent downgrade.

## Gate 9 — operational readiness

- [ ] 9.1 Add safe structured metrics/logging, correlation, latency/error distributions, health/readiness, bounded scheduling/backpressure, circuit breaker and emergency dynamic kill switch. **Spec:** `bounded-browser-execution`, “Safe operational telemetry…” **Verify:** tests assert sensitive canaries are absent, metrics emitted for every terminal class, kill switch disables browser starts and graceful shutdown drains/terminates within bounds.
- [ ] 9.2 Define measurable service objectives, alerts, operator/runbook and dynamic rollback procedure. **Spec:** `dynamic-runtime-qualification`, “Promotion is staged…” **Verify:** tabletop/runbook exercise demonstrates kill-switch activation and static-only rollback without losing valid snapshots.

## Gate 10 — staged promotion (NOT STARTED)

- [ ] 10.1 Progress only through internal fixtures → explicitly allowlisted destinations → authorized private beta → limited traffic → broader production, with owner approval at the release gate. **Spec:** `dynamic-runtime-qualification`, “Promotion is staged…” **Verify:** release evidence checklist shows every mandatory gate passed and approval recorded; absent approval, do not deploy, publish, merge, or enable arbitrary destinations.
