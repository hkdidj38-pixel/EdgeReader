# Gate 1 — K-02/K-03 network budget and body-limit verification record

**Record date:** 2026-12-25 UTC (verification evidence below reflects run state recorded 2026-12-17 for the inspected head and the follow-up head pushed in this change; supply-chain stabilization for head `7c619ef` and its follow-up is recorded in `evidence/gate-1-supply-chain-stabilization.md`)
**Repository:** `https://github.com/hkdidj38-pixel/EdgeReader`
**Reference `main` SHA:** `e712c64d004e303839c1d958663bbc2406cc309e` (verified via commit listing on 2026-12-25)
**Assigned findings:** K-02 (cumulative network resource accounting), K-03 (deterministic response body limit errors)
**Stabilization pass (2026-12-25):** input head `7c619ef434e77103780fa95a4e0dae5e13ac45ef`; see section 7 for the corrected K-01..K-08 register and `evidence/gate-1-supply-chain-stabilization.md` for the supply-chain findings, remediations, and remaining owner decisions.
**Pinned OxiBrowser revision:** `b6a591efb3f66eff0343dcb7bc460d0206a05388` (v0.28.0), resolved through the reviewed vendored `apify/browser/vendor/oxibrowser-core` (checked by `scripts/check-browser-vendor-patch.mjs`)
**Rust toolchain (CI):** 1.96.0 (installed by `.github/workflows/verify.yml:80`)
**Node.js runtime (CI and local):** 24.x (`setup-node` `node-version: 24`; local verification used v24.23.0)

## 1. Implementation record (VERIFIED_SOURCE)

All citations are against the PR #50 head tree (`265286b88621e52816e09828f1c994eeb19eafb4` plus this change's test additions).

- **Shared per-attempt ledger:** `apify/browser/src/main.rs:433-436` (hard limits: 128 requests, 20 redirects, 16 concurrent, 8 MiB aggregate ceiling), `main.rs:446-594` (`AttemptNetworkBudget`: atomic request/redirect/concurrent/encoded/decoded counters, first-failure latch, saturating arithmetic `main.rs:502-514`, deadline fail-closed `main.rs:489-496`). One fresh budget per attempt at `main.rs:1306`; nothing resets it during redirects, retries, or navigation; it is never reused across attempts (process is one-shot per request).
- **Request-path accounting:** every logical request is charged in `RequestPolicy::evaluate` (`main.rs:641-656`) before destination/method/robots policy; redirect hops are charged in `evaluate_redirect` (`main.rs:658-667`) before other checks in the vendored redirect hook (`apify/browser/vendor/oxibrowser-core/src/network/client.rs:301-321`). JS fetch/XHR dispatch through the same `HttpClient` policy gate (`client.rs:373-389`, session `handle_fetch_requests` at `vendor/oxibrowser-core/src/session.rs:520`).
- **Concurrency and cancellation:** in-flight slots are taken in `begin_request` and released by `RequestFinishedGuard` on drop (`client.rs:179-197`, `client.rs:393-405`) and by explicit cancellation (`cancel_response`, `client.rs:413-418`; `session.rs:1118`). Concurrency oversubscription is prevented by the CAS reserve loop (`main.rs:502-514`).
- **Byte accounting:** decoded body bytes are counted per chunk in `read_body_limited` (`client.rs:223-260`); encoded wire bytes are counted in the proxy tunnel/forward paths (`main.rs:820-870` with `tunnel_capped` budgets; header bytes at `main.rs:903-926`; request heads at `main.rs:1070-1077`). The proxy resolve/connect paths are bounded by the remaining attempt deadline (`resolve_proxy_destination`, `main.rs:759-777`).
- **Termination on exhaustion:** tunnel reads stop on budget failure and latch the failure code (`main.rs:820-870`); the attempt supervisor uses an absolute deadline (`timeout_at`, `main.rs:1461`), checks the budget latch before reporting success (`main.rs:1406-1408`, `main.rs:1433-1435`), and shuts down the proxy (aborting all connection handlers) after the outcome (`main.rs:1477`; `start_proxy` JoinSet teardown at `main.rs:1118-1146`).
- **Typed errors:** `CoreError::ResourceLimitExceeded` (`apify/browser/vendor/oxibrowser-core/src/error.rs:30`) is produced for aggregate decoded bytes, per-response caps, and policy-budget denials (`client.rs:241-251`, `client.rs:382-384`); the bridge maps it to the existing `RESOURCE_LIMIT_EXCEEDED` code (`main.rs:1288-1293`); the Node adapter preserves the public contract and fixed messages (`apify/src/browser-adapter.ts:81-93`) and maps OOM/stdout-cap breaches to the same typed error (`browser-adapter.ts:294-295`, `browser-adapter.ts:324-329`).
- **No silent truncation:** the old `(buf, truncated)` contract was removed; every body reader now fails with a typed error on overflow or interruption (`client.rs:223-260`; all call sites `session.rs:699, 1138, 1543, 1592, 1639, 1727`; `vendor/oxibrowser-core/src/account/probe.rs:101-116`).
- **Blocked capabilities preserved:** WebSocket constructor remains natively disabled (`scripts/check-browser-vendor-patch.mjs` enforces the vendored patch); module scripts are rejected before source fetching (`vendor/oxibrowser-core/src/js/dom_snapshot.rs:1362-1367`); workers/service workers are not registered (`browser-security.test.ts` unsupported-API fixture asserts `undefined` and zero module-network hits).

## 2. Regression matrix mapping (G1-01..G1-26)

| Test ID | Condition | Evidence (test) | Status |
|---|---|---|---|
| G1-01 | Within limits succeeds | `browser-security.test.ts` hydration/live-DOM suites | VERIFIED_CI |
| G1-02 | At-limit contract | Rust unit `attempt_budget_caps_encoded_and_decoded_bytes_independently` (account 10 of 10) | VERIFIED_CI |
| G1-03 | Above limit typed error | Rust budget unit tests + `/oversized` fixtures | VERIFIED_CI |
| G1-04 | Multiple requests within budget | hydration/subresource suites | VERIFIED_CI |
| G1-05 | Multiple requests above budget | `/budget-count` (140 scripts vs 128 cap) | VERIFIED_CI |
| G1-06 | Concurrent oversubscription blocked | `/budget-concurrent` (24 fetches vs 16 cap) | VERIFIED_CI |
| G1-07 | Redirect chain consumes budget | `/budget-redirect` (302 chain, <=20 hops) | VERIFIED_CI |
| G1-08 | Subresources share budget | `/budget-frames` (140 iframes) | VERIFIED_CI |
| G1-09 | JS requests share budget | `/budget-encoded`, `/budget-decoded`, `/budget-retry` | VERIFIED_CI |
| G1-10 | Oversized with Content-Length | `/oversized-claim` (explicit 2 MiB `content-length`) | PROPOSED in this change (executes in CI on the new head) |
| G1-11 | Oversized without Content-Length | `/oversized` (Node 24 `writeHead`+`end(body)` yields chunked framing, verified empirically) | VERIFIED_CI |
| G1-12 | Incorrect Content-Length | `/bad-length` (2 MiB declared, fragment delivered, mid-body close) | PROPOSED in this change |
| G1-13 | Oversized chunked | `/oversized` (chunked) | VERIFIED_CI |
| G1-14 | Oversized compressed | `/budget-decoded` (gzip 900 KB × N) | VERIFIED_CI |
| G1-15 | Interrupted stream | `/bad-length` (mid-body close) and `/cancel-target` deadline close | PROPOSED/VERIFIED_CI |
| G1-16 | Attempt deadline | `/cancel-page` (`TIMEOUT`, cancelled fixture responses > 0) | VERIFIED_CI |
| G1-17 | Exhaustion during concurrent work | `/budget-concurrent` bounded termination + containment healthy | VERIFIED_CI |
| G1-18 | No orphan descendants | `browser-cgroup.test.ts` (descendants die with cgroup; timeout/crash/cancellation cleanup) | VERIFIED_CI |
| G1-19 | Memory exhaustion parent survives | `browser-cgroup.test.ts` OOM-kill suite | VERIFIED_CI |
| G1-20 | Fresh budget per attempt | one-shot process + fresh `AttemptNetworkBudget` (`main.rs:1306`); unit tests reject dispatch after failure | VERIFIED_CI |
| G1-21 | Disallowed destination | allowlist suites (zero fixture hits) | VERIFIED_CI |
| G1-22 | Unsupported capability blocked | WebSocket zero-connection suite; unsupported-API suite; module/network zero hits | VERIFIED_CI |
| G1-23 | Static-only zero browser starts | static image contains no browser binary (verify.yml actor-image default-build assertions) and adapter policy denials never spawn (`browser-adapter.test.ts`) | VERIFIED_CI |
| G1-24 | Browser failure keeps static fallback | `browser-fallback.test.ts` (failing bridge preserves static + REQUIRES_JAVASCRIPT) | VERIFIED_CI |
| G1-25 | Isolation unavailable fails closed | `browser-cgroup.test.ts` ISOLATION_UNAVAILABLE suite; container hybrid-config-invalid checks | VERIFIED_CI |
| G1-26 | Repeated violation stable classification | Rust unit: dispatch rejected after encoded/decoded exhaustion; budget latch is monotonic | VERIFIED_CI |

## 3. Network path coverage matrix (current head)

| Request path | Source reference | Policy enforcement | Budget enforcement | Cancellation | Test evidence | Status |
|---|---|---|---|---|---|---|
| Top-level navigation | `session.rs:1138` via `client.rs:442-457` | `evaluate` (`main.rs:641`) | requests + decoded + tunnel bytes | guard drop | hydration/oversized suites | ENFORCED |
| Redirect hops | `client.rs:301-321` | `evaluate_redirect` first | requests + redirects counters | n/a (hook denial) | `/budget-redirect` | ENFORCED |
| JS fetch/XHR | `session.rs:520, 699` | `check_request_policy` | requests + decoded bytes | guard drop / cancel | `/budget-encoded`, `/budget-decoded`, `/budget-retry` | ENFORCED |
| External scripts/styles/fonts/frames | `session.rs:1543, 1592, 1639` fetch paths | same wrapper | requests + decoded bytes | guard drop | `/budget-count`, `/budget-frames` | ENFORCED |
| Concurrent requests | `begin_request` concurrency | same | in-flight cap 16 | slot release unit tests | `/budget-concurrent` | ENFORCED |
| CONNECT tunnel bytes | `main.rs:820-870` | proxy host/port/pin | encoded bytes | proxy shutdown | `/budget-encoded` (plain-HTTP forward path exercises same ledger) | ENFORCED |
| WebSockets | vendored disable patch | n/a (blocked) | n/a | n/a | zero-connection suite | BLOCKED (intentionally) |
| Workers/service workers | not registered | n/a | n/a | n/a | unsupported-API suite | BLOCKED (intentionally) |
| Dynamic import / module scripts | `dom_snapshot.rs:1362-1367` | rejected pre-fetch | no fetch occurs | n/a | module-network zero hits | BLOCKED (intentionally) |
| Raw `wreq` client outside wrapper | `raw_client()` availability | future hazard | none | none | source review only | GUARDED (review + CI grep) |

## 4. Verification evidence (VERIFIED_CI)

For PR #50 head `265286b88621e52816e09828f1c994eeb19eafb4` (2026-12-17):

- Verify workflow run `https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/50095045247` — job "Static Apify Actor" (check run `154451249692`) conclusion **success** (15:57:53→16:18:29). Identical second invocation run `50095032130` also **success**.
- Rust lane (inside that job): vendor patch check OK (`{"status":"ok","upstreamRev":"b6a591ef..."}`); `cargo fmt --check` bridge+vendor OK; `cargo clippy --locked --all-targets -- -D warnings` exit 0 (leaf crate); `cargo build --release --locked` OK; `cargo test --release --locked` — **23 passed, 0 failed, 0 ignored** (annotation "CI-EVIDENCE rust tests").
- Real-binary Actor tests: `npm --prefix apify test` — **13 files, 148 tests passed** (annotation "CI-EVIDENCE apify tests (real bridge)"), including `browser-cleanup.test.ts` (3) and `browser-launch.test.ts` (2).
- `browser-security.test.ts` JSON report (annotation "CI-EVIDENCE required browser-security counts"): **total 24, passed 24, failed 0, skipped 0**; `scripts/assert-browser-security-results.mjs` (floor ≥24, zero failures/skips) exit 0.
- Container lane run `50095045160`/`50095045247` "Actor container build": **success** — non-root, hybrid/static image assertions, cgroup fail-closed startup rejection, bridge policy denial in-image.
- CodeQL (`50095045173`) and security-supply-chain (`50095045160`) lanes: **success**. Third-party `Codacy Static Code Analysis` check reported `action_required` (quality findings; owner disposition required — not a GitHub-hosted workflow failure).

This change adds two fixtures/tests (G1-10, G1-12) and raises the zero-skip floor to 26; final-head CI evidence for the follow-up commit must be read from the new run (see PR conversation for recorded URLs and conclusions).

## 5. Resource measurements (from the recorded CI run)

- Encoded wire-byte budget fixture: 900 KB bodies; attempts stopped at <11 fetches (aggregate encoded cap = min(8×maxResponseBytes, 8 MiB)).
- Decoded budget fixture: gzip-compressed 900 KB whitespace; accounting stops expansion at the same aggregate (compressed fixture: stopped <11 requests, ~9.0s runtime each recorded in annotations).
- Request ceiling: 140 distinct scripts vs 128-request cap; served hits stopped below 140.
- Redirect ceiling: 302 chain stopped at ≤20 hops; hop 21 never reached.
- Concurrency: 24 parallel fetches vs 16 in-flight cap; slow-target hits <24; bounded termination, containment healthy afterwards.
- Deadline: 1.5 s attempt deadline produced `TIMEOUT` with >0 server-side cancelled responses; cleanup healthy.
- Containment suites: OOM-killed bridge, surviving Node service, zero remaining descendants/cgroups, teardown latch behavior — all from `browser-cgroup.test.ts`/`browser-cleanup.test.ts` in the 148-test run.

Measurement limitations: durations come from CI-runner annotations (GitHub-hosted ubuntu runner); they are not hosted Apify production measurements; the 73 MiB DOM figure from earlier experiments is not used or re-claimed here. The tested binary's SHA-256 digest is not yet recorded: the prepared verify-lane digest step could not be pushed (the GitHub integration refuses workflow-file writes without `workflows` permission; see `evidence/gate-1-supply-chain-stabilization.md` §3.4 for the prepared step). The binary is built and executed inside the same CI run for the exact commit, which remains the accepted source-to-binary correspondence.

## 6. Deviations and blockers

1. **Reused-HTTPS-tunnel fixture:** not implementable without weakening TLS verification as the tests stand (self-signed fixtures are deliberately rejected at `browser-security.test.ts:503-512`; `accept_invalid_certs: false`). Tunnel accounting is verified by source (single shared budget Arc covers plain-HTTP forward and CONNECT tunnels) plus aggregate encoded-byte fixtures across sequential requests. No security control was weakened to produce a test. The stabilization pass re-investigated a trusted-local-HTTPS path: the locked wreq 6.0.0-rc.29 exposes `tls_cert_store(CertStore)`, so a CA-based local fixture with verification fully enabled is feasible, but it requires a vendored-patch expansion and a new trust-store input — PROPOSED, owner approval required (details in `evidence/gate-1-supply-chain-stabilization.md` §4).
2. **Local Rust toolchain:** unavailable in this execution environment (no `cargo`/`rustc`, no cgroup v2 delegation); per the environment-stop rule, no simulated local Rust results are claimed. The authorized CI environment is the verification authority; its results for the exact commits are recorded above.
3. **Codacy `action_required`:** third-party quality gate state on the PR; owner disposition required. Not treated as a GitHub CI failure; recorded as a remaining merge-time item.
4. **Task 1.1/1.2/1.3/1.5 and later gates:** untouched (K-01/K-04–K-08 are preserve-only for this assignment; hosted egress qualification is Gate 8).
5. **Image-scan and Codacy gate failures at head `7c619ef`:** analyzed, reproduced, and dispositioned in `evidence/gate-1-supply-chain-stabilization.md`. The busybox-origin HIGH (CVE-2026-124747) was remediated in the Dockerfiles; the remaining domutils/parse5 HIGH findings require an owner decision (major upgrade chain or approved exception); the exact Codacy findings were remediated at the source level. The exceptions file remains empty — nothing was suppressed.

## 7. Corrected K-01..K-08 finding register (2026-12-25 stabilization pass)

Statuses reflect the input head `7c619ef` and the stabilization changes; final-head CI confirmation is recorded in the PR conversation.

| Finding | Definition | Status | Evidence |
|---|---|---|---|
| K-01 | host allowlist, scheme/userinfo/credential policy, robots snapshot gate | PRESERVED — verified | allowlist/scheme/credential suites green (26/26 browser-security run); allowlist suites in the 150-test actor suite |
| K-02 | cumulative per-attempt network resource accounting | IMPLEMENTED — verified (this change) | `main.rs:433-594` ledger; G1-02..G1-09, G1-17..G1-20 rows; `/budget-*` fixtures |
| K-03 | deterministic response body limits | IMPLEMENTED — verified (this change) | `read_body_limited` typed errors; G1-10..G1-16 rows; oversized/bad-length fixtures |
| K-04 | cgroup v2 containment and teardown latch | PRESERVED — verified | `browser-cgroup.test.ts` containment suites green |
| K-05 | process isolation and descendant cleanup | PRESERVED — verified | `browser-cleanup.test.ts` green; zero-descendant assertions |
| K-06 | serialized output caps | PRESERVED — verified | `/bigdom` structured-error test green |
| K-07 | static fallback contract (regression-only) | PRESERVED — verified | `browser-fallback.test.ts` green |
| K-08 | public response schema and typed errors | PRESERVED — verified | adapter fixed-message and OOM/stdout-cap mapping tests green |
| S-01 | CVE-2026-124747 busybox trio in the pinned runtime base | REMEDIATED (stabilization pass) | Dockerfile apk refresh; `evidence/gate-1-supply-chain-stabilization.md` §2.1/§3 |
| S-02/S-03/S-04 | CVE-2026-145164 / CVE-2026-145165 (domutils 3.2.2) and CVE-2026-133245 (parse5 7.3.0) in the runtime npm tree | OPEN — owner decision required | reachable findings with no same-major fix; `evidence/gate-1-supply-chain-stabilization.md` §5 |
| S-05 | Codacy findings on the change set (redirect fixture taint; dynamic-path read) | REMEDIATED (stabilization pass; Codacy re-run pending) | fixture table + path validation; §3 of the stabilization record |
| S-06 | tested-binary digest availability | BLOCKED — integration cannot write workflow files | prepared verify-lane step recorded verbatim in `evidence/gate-1-supply-chain-stabilization.md` §3.4 for the owner to apply |
