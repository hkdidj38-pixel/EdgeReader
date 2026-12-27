# Gate 0 — read-only baseline and gap analysis

**Audit date:** 2026-12-17 UTC
**Repository:** `hkdidj38-pixel/EdgeReader`
**Audited canonical main SHA:** `e712c64d004e303839c1d958663bbc2406cc309e`
**Active work branch:** `arena/ca2fbd57-edgereader` at `9bd06ead10cc144ead8208661c11b50ef9ce54c7` (stale relative to main)
**Method:** fetched `origin/main`, read its tracked tree via a temporary archive, inspected code, test definitions, manifests, OpenSpec files and workflow configuration. No source/runtime tests, benchmark, hosted execution, deployment, paid service, or external target probing was performed in this audit.

## Executive assessment

**Gate 0 status: PARTIAL — baseline documented; production verification is not established.**

The current canonical `main` is materially more advanced than this work branch's starting tree and already contains OxiBrowser/Boa code, browser request mediation, an enforcing local proxy, a WebSocket-disable vendor patch, per-attempt cgroup code, a hybrid Actor/server profile, and CI/security lanes. This audit does not repeat prior implementation work or call those features production verified.

The clearest current production blocker is not simply the absence of a proxy. Source describes a `RequestPolicy` in OxiBrowser's `HttpClient` before HTTP/TLS dispatch, a bridge proxy that resolves and pins destinations, strict host/method/robots rules, and native WebSocket disablement. The source also says arbitrary-destination execution remains disabled/no-go. Remaining production evidence gaps include complete proof that every supported browser mechanism traverses the policy, a global per-attempt request/byte budget (rather than connection/per-response ceilings), independent hosted OS egress enforcement, actual Apify resource/isolation verification, representative framework compatibility, and an agreed persistence/quota model for multi-instance topology.

The latest `main` dynamic code is not present in this active branch. The active branch is a minimal earlier scaffold; it has no OpenSpec tree or Rust/browser runtime at its base. Changes in this turn are OpenSpec artifacts based on the inspected main evidence only. No implementation claim is made for code absent from the active branch.

## Repository, dependency and OpenSpec evidence

- `git ls-remote origin refs/heads/main` and `git fetch --no-tags origin main` both identified `e712c64d004e303839c1d958663bbc2406cc309e`; commit message is merge PR #49, dated 2026-12-17.
- Latest-main Rust manifest: `apify/browser/Cargo.toml` pins OxiBrowser to `b6a591efb3f66eff0343dcb7bc460d0206a05388` (v0.28.0); `Cargo.lock` contains `boa_engine` 0.24.1. `VENDOR-PATCH.md` documents the vendored WebSocket-disable delta and rollback; `UPSTREAM-LICENSE` carries the upstream MIT text. Root/project packages declare Elastic-2.0 and Node `>=24`.
- Existing OpenSpec convention is `openspec/config.yaml` with `schema: spec-driven`, change metadata `.openspec.yaml` (including `created`), and `proposal.md`, `design.md`, `tasks.md`, plus capability specs under `specs/<name>/spec.md`.
- Relevant GitHub history: PRs #31–#34 and #49 are merged into main; PR #30 (`https://github.com/hkdidj38-pixel/EdgeReader/pull/30`) is an open research PR against main and explicitly describes its benchmark/evidence as experiments and arbitrary-destination execution as no-go. Its reported numbers and findings are not treated as verified properties of the fetched main commit. Other open PRs include dependency/readme maintenance; none was used as implementation authority for this audit.
- Workflow evidence: `.github/workflows/verify.yml` declares Node 24, root tests, Apify typecheck/tests/build, Rust 1.96 build/tests, and static/hybrid container checks; `security-supply-chain.yml` declares dependency review, image scans, Rust audit and SBOMs; `codeql.yml` runs JS/TS CodeQL. Workflow definitions show intended CI coverage only; no run result was queried or inferred here.

## Architecture and path inventory

| Capability / path | Evidence in latest main | Classification | Important boundary or gap |
|---|---|---|---|
| Static extraction | Shared code in `src/core/*`; REST pipeline in `src/core/pipeline.ts`; Node transport in `apify/src/node-http-transport.ts`; static Actor in `apify/src/router.ts`/`main.ts` | **Locally evidenced; not rerun in this audit** | Static remains default. The Node transport resolves once, validates every answer, dials a validated address, keeps TLS hostname verification, and disables pooling. Do not confuse static transport evidence with browser-host containment. |
| OxiBrowser bridge lifecycle | `apify/browser/src/main.rs`; `apify/src/browser-adapter.ts`; one JSON request/response, new process/session, minimal `PATH`, output cap, timeout, cleanup/cgroup latch | **Experimental** | Code and tests exist; hosted cleanup/isolation is not established. |
| OxiBrowser revision/vendor state | `apify/browser/Cargo.toml`, `Cargo.lock`, `VENDOR-PATCH.md`, vendor sources | **Locally evidenced** | Pinned revision and upstream patch provenance are explicit. Re-vendoring/CI must preserve patch and license obligations. |
| Boa engine | `Cargo.lock` locks `boa_engine` 0.24.1; vendor `js/runtime.rs` and `config.rs` define runtime execution/time/loop controls | **Experimental** | Dependency presence and loop limits do not prove broad ECMAScript/Web API or framework compatibility. No independent reference-browser differential qualification is present in this audit. |
| DOM creation/mutation and serialization | OxiBrowser vendor DOM/render/JS files; bridge `serialize_bounded`; bridge config provides DOM node/depth/text/attribute/output limits | **Experimental** | Source contains counters/caps. Full mutation-count coverage, framework correctness and aggregate memory behavior are not proven by this source review. |
| Navigation and redirects | `vendor/oxibrowser-core/src/network/client.rs` checks request policy pre-dispatch and redirects; bridge validates initial URL and final host | **Locally evidenced in code; end-to-end policy verification incomplete** | Redirect path is visible in the HTTP client. Redirect edge cases and all transport paths still need controlled adversarial tests. |
| Fetch/XHR | Vendor `js/runtime.rs` describes a background fetch bridge; vendor `session.rs`/`network/client.rs` integrate it with the session HTTP client and `RequestPolicy` | **Experimental** | Source evidence suggests shared policy route; must prove no bypass, including all method/header redirect cases, in the real binary. |
| Scripts/styles/images/fonts/frames/imports | `tab.rs`/`session.rs` resource loader and DOM resource extraction; `HttpClient` is the intended client path | **Experimental / not fully traced** | Current bridge tests show selected subresource/hydration cases, not a comprehensive matrix for each type, nested frames, module imports, redirects, and origin transitions. |
| Workers/service workers | No complete qualification evidence found in inspected browser adapter/tests; network mediation path not established | **Missing / security blocked if exposed** | Disable unless capability support and same-policy egress can be demonstrated. |
| WebSockets | OxiBrowser upstream used a direct tokio-tungstenite path; `VENDOR-PATCH.md` documents disabling constructor and bridge thread; bridge sets `disable_websocket: true`; security test asserts no socket | **Security blocked (intentionally disabled); locally evidenced patch** | Keep disabled until equivalent DNS pinning, policy, byte/request budgets, lifecycle and hosted containment are demonstrated. |
| Canonical URL, schemes, host allowlist, methods, credentials | Bridge `validate_request` and `BridgeRequestPolicy` reject non-HTTP(S), userinfo, non-GET/HEAD, unauthorized hosts, and credential headers; adapter requires explicit host list | **Locally evidenced; test-required** | Policy and proxy checks are separate; every code path and canonicalization edge remains a release test. No caller/service credentials are passed in adapter env. |
| DNS/IP/TLS | Bridge `resolve_and_pin` calls `lookup_host`, checks all returned IPs with mirrored blocked ranges, and dials a selected validated IP; strict mode uses allowlisted hosts/ports; `accept_invalid_certs: false` | **Locally evidenced, hosted egress unverified** | Rust classifier mirrors TS tables and may drift. TLS/cert/hostname and rebinding need integration tests. HTTP CONNECT is opaque to the proxy; pre-TLS `RequestPolicy` is relied on for HTTPS URL/method/header/robots controls. |
| Proxy | `main.rs` starts a per-attempt loopback proxy; it gates hosts/ports, strips credential/connection headers for plain HTTP, and caps tunnel/plain-HTTP traffic per connection | **Experimental** | Loopback proxy is not an OS boundary. Existing caps include 256 proxy connections and individual response/tunnel limits; source does not demonstrate one cumulative request/byte ledger across every HTTP request in an attempt, particularly reused HTTPS tunnels. The proxy itself does not substitute for bridge pre-dispatch policy. |
| Robots | Hybrid fallback rechecks target via shared TS policy and builds bounded snapshot; Rust hook checks snapshot origin/path for requests; vector/test evidence is present | **Locally evidenced; parity and lifecycle need retesting** | Snapshot must be current and applicable per hop; fail-closed semantics and TS/Rust parity require adversarial vectors. |
| Browser resource limits | Rust bridge hard caps timeout, response, serialized output, DOM nodes/depth; loop iteration limits; Node adapter output/RSS handling; cgroup v2 per-attempt `memory.max`, swap and cleanup; concurrency cap 1 | **Locally evidenced, hosted verification missing** | Hard CPU/Boa heap/mutation/timer/pending-task limits are not all evidenced as independently enforced. Main code comments state Boa lacks heap cap; RSS monitor/cgroup is relied upon. Hosted Apify behavior is unknown. |
| REST and MCP | `src/routes/open.ts`, MCP server and shared `openUrl`; server fallback injected only in hybrid profile; auth/rate limits shared in app | **Partially implemented** | Static and low-confidence gated fallback exist, but public API does not expose unified `render: static|auto|dynamic`, wait strategy, or consistent execution metrics/status. |
| Batch Actor | static Actor and separate hybrid router/entrypoint, `mode: static|hybrid`, sequential batch; distinct Actor schemas/profiles | **Partially implemented** | Semantics differ from requested unified modes. Compatibility and output consistency with REST/MCP remain to be specified/tested. |
| SQLite snapshots | `apify/src/sqlite-store.ts` uses Node `node:sqlite`, migrations, transactions and owner/expiry checks; file comments state local-only and not guaranteed across replacement | **Locally evidenced** | No cross-instance durability/continuity. SQLite is not safe as shared file across independent Actor instances. Architecture decision required only if topology needs it. |
| Authentication/rate limits | shared API-key/auth middleware and owner-bound snapshots; in-memory limiter in `src/security/rate-limit.ts`; Actor server notes one-process behavior | **Locally evidenced** | Distributed quota enforcement is absent. Actual platform proxy/IP behavior and multi-instance tenant quotas need hosted tests. |
| Operational controls | server health/readiness, bounded graceful shutdown, browser teardown circuit latch, structured event logs | **Partially implemented** | Full metrics/latency distributions, correlation, SLOs/alerts, production circuit breakers, kill-switch runbook and hosted restart/cancellation evidence are not established. |
| CI/dependency supply chain | verify, hybrid container, security-supply-chain, CodeQL workflows exist | **Configured, not verified in this audit** | Workflow presence is not a passing run. Rust CodeQL coverage was not observed in the inspected CodeQL language matrix; record as gap to decide. |
| Hosted Apify qualification | No hosted execution evidence was retrieved; hybrid profile is an opt-in Docker/runtime profile and code requires cgroup delegation | **Missing / BLOCKED** | Need authorized actual hosted run proving cgroup/resource/network/process/storage/auth/quota/rollback behavior. No deployment or paid run performed. |
| Framework compatibility | `apify/tests/browser-security.test.ts` includes script hydration and hostile loop cases; browser vendor has API unit tests | **Experimental** | No deterministic React/Next.js/Vue/Angular/Svelte fixture qualification suite or comprehensive compatibility matrix was found. |
| Performance / reliability | Open PR #30 contains unmerged experimental profiling materials; main has a container workflow smoke measurement artifact path | **Experimental / not a production claim** | No current-main reproducible p50/p95/p99, failure-inclusive reliability, cost, 10k soak, or hosted results were established by this audit. |

## Security-relevant conclusions

1. **No arbitrary-URL production rendering.** Main source and capability route explicitly state unrestricted destinations are false; browser attempts require an operator host allowlist and strict containment gate. Preserve this.
2. **Transport containment exists in layers but is not promoted as complete.** The in-process `RequestPolicy` is called at OxiBrowser `HttpClient` dispatch and redirect handling; the local proxy independently validates DNS resolution and dials an IP. For HTTPS the proxy sees CONNECT, not encrypted request content; the hook before TLS is therefore essential. A single source review cannot prove that every browser-internal, future, or worker pathway reaches that hook.
3. **Global budget completeness is a blocker.** Code demonstrates a 256-connection cap and per-connection/per-response/tunnel caps, but not a single aggregate byte/request accounting mechanism covering all logical HTTP exchanges in a browser attempt. Add an independent ledger and tests or prove an equivalent hard global limit.
4. **Hosted cgroup/egress is a blocker.** The source fails closed when cgroup v2 is not delegated and CI tests may run under a configured Linux/container. No Apify-hosted evidence confirms delegation, accounting, kill behavior, or OS-level egress restrictions. Do not infer hosted support from local cgroup tests.
5. **Compatibility and public contract are blockers to stable promotion.** Current framework fixture coverage is not representative. Actor modes and REST/MCP contracts do not yet implement the requested common `static|auto|dynamic` semantics and bounded readiness/result metadata.
6. **Persistence/quota claims must stay topology-scoped.** Local SQLite and per-process limiters are useful for single-process deployments; they do not imply multi-instance continuity or global quotas.

## Formal OpenSpec validation

- Obtained the current CLI via `npx --yes @fission-ai/openspec@2.4.1`; version reported `2.4.1`. The CLI confirms the `spec-driven` workflow (proposal → specs → design → tasks) and parses `openspec/config.yaml`/change metadata.
- First strict validation exposed that specs needed `## ADDED Requirements` delta sections and warned that two requirement descriptions were too long. Those six specs were corrected; no requirements were removed. Final commands: `OPENSPEC_TELEMETRY=0 npx --yes @fission-ai/openspec@2.4.1 validate production-grade-dynamic-runtime --type change --strict --no-interactive` → **PASS**; `... validate --all --strict --no-interactive` → **2 passed, 0 failed** (both active changes).
- `status --change production-grade-dynamic-runtime` reported all 4 planning artifacts complete. Change requirements/scenarios are validated by the CLI. It did not validate runtime code.

## Node.js 24 / Apify baseline results (before runtime modifications)

The environment's installed Node was v22.22.3, so Node v24.24.0 was obtained as a temporary npm registry package under `/tmp` (not added to the repository). Commands below ran with that binary first in `PATH`; npm was 10.9.8. Root and Apify `npm ci` succeeded but reported 4 and 8 moderate dependency advisories respectively (the audit counts overlap/are package-scope-specific).

- `npm run lint` — **PASS**, exit 0; Biome printed informational suggestions only.
- `npm run typecheck` — **PASS**.
- `npm run typecheck:node` — **PASS**.
- `npm run typecheck:transport` — **PASS**.
- `npm run test:node` — **PASS**; native document check cases: valid golden, Unicode, truncation, content cap, element cap.
- `npm run test:transport` — **PASS**, 25 named transport/pipeline checks.
- `npm run test:policy` — **PASS**, 26 named policy/DNS/TLS checks.
- `npm test` — **PASS: 9 files, 94 tests**.
- `npm run test:security` — **PASS: 32 files, 345 tests**.
- `npm --prefix apify run typecheck` — **PASS**.
- `npm --prefix apify test` — **12 files and 124 tests passed; 1 file / 14 tests skipped**. All 14 `browser-security.test.ts` tests require the built real browser binary and were skipped because Rust tooling/binary is unavailable. This is not browser security qualification.
- `npm run build` (static Node 24 Apify bundle) — **PASS**.
- `npm --prefix apify run build:hybrid` — **PASS** (JS bundle only; does not build Rust bridge).
- `node scripts/check-static-release.mjs` — **PASS**.
- Rust baseline commands `cargo fmt --check --manifest-path apify/browser/Cargo.toml`, `cargo clippy --locked --manifest-path apify/browser/Cargo.toml --all-targets -- -D warnings`, and `cargo test --locked --manifest-path apify/browser/Cargo.toml` — **BLOCKED: `cargo: command not found`**. `rustc` is also absent. Docker/container checks are **BLOCKED: Docker is not installed**. No Rust test count or container result is claimed.

## Gate 0 conclusion / handoff

Branch reconciliation and strict OpenSpec validation are complete. Node and Apify JavaScript baseline checks are green, but Rust and real-browser baseline checks are blocked by missing toolchains, with browser-dependent tests skipped. Therefore **Gate 0 remains PARTIAL, not VERIFIED**. The Gate 1 source matrix is in `network-mediation-matrix.md`. No zero-bypass, Rust, hosted, or dynamic-runtime qualification is claimed. No runtime source was changed before these baseline results were captured.
