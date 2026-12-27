# Gate 2 / K-01 — OxiBrowser network kernel evidence record

**Record date:** 2026-12-25 UTC
**Repository:** `https://github.com/hkdidj38-pixel/EdgeReader`
**Base (verified `origin/main`):** `3fbc64ee6bf3cc3f81ea3fb3147d79ca05584bf4`
**Branch:** `security/oxibrowser-network-kernel`
**Head:** working tree at evidence authoring; final head/PR URL recorded in the draft PR body after commit/push.
**Pinned OxiBrowser:** `b6a591efb3f66eff0343dcb7bc460d0206a05388` (v0.28.0) via the reviewed vendored `apify/browser/vendor/oxibrowser-core`.
**Environment:** Debian 13, uid 10001 (non-root), Node 24.24.0/npm 11.21.3. No `cargo`, `rustc`, or `rustfmt`; no Docker/Podman; no sudo; cgroup v2 is present but not delegated.

## Verdict

K-01 connection-time SSRF enforcement is **source-verified and regression-covered** in the project-owned bridge: the proxy resolves once per connection, rejects blocked or mixed address sets before dialing, dials only a validated IP, and uses the same path for CONNECT and plain HTTP. No bypass was found in the audited paths. The new rebinding tests are **authored but not compiled or executed locally** because the sandbox has no Rust toolchain; the real-binary suite and image/container checks are **pending CI**. Do not claim runtime proof, hosted/OS egress, or a tested-binary digest from this record. The change is proposed as a draft PR for CI verification; it does not merge, deploy, enable dynamic production, or weaken any contract.

## What changed

- Added a test-only `DestinationResolver` seam (`Arc<dyn Fn(&str, u16) -> Vec<IpAddr> + Send + Sync>`) and `resolve_and_pin_with` / `resolve_proxy_destination_with` / `start_proxy_with`. Production passes `None` and retains `lookup_host`; the plain-HTTP absolute-form path now uses the same `_with` path as CONNECT.
- Added four Rust regression fixtures: a resolver sequence (public → private →
  mixed), end-to-end CONNECT/plain-HTTP rebinding tests where the second
  connection is denied with zero loopback origin dials, and a plain-HTTP
  no-upstream-pooling test where two destinations each receive their own upstream
  connection.
- Added this OpenSpec change, spec, design, tasks, and evidence. No vendored OxiBrowser edit, no TypeScript/static runtime edit, no new runtime dependency, no permanent browser fork.

## Source map (current head)

| Symbol / area | Lines | Role |
|---|---|---|
| `validate_request` | `apify/browser/src/main.rs:132-181` | HTTP(S)-only, no userinfo, explicit host, scheme/port and budget caps |
| `AttemptNetworkBudget` | `:447-594` | Shared per-attempt request/redirect/concurrency/encoded/decoded/deadline ledger |
| `BridgeRequestPolicy` | `:597-712` | Pre-dispatch method/host/port/header/robots policy |
| `ProxyPolicy` | `:714-733` | Allowlist, pinned tier, response cap, allowed ports, connection cap, budget |
| `DestinationResolver` / `resolve_and_pin_with` | `:730-770` | Test seam; resolve once, classify every address, reject any blocked in pinned mode, dial first validated IP |
| `resolve_and_pin` (test helper) | `:772-775` | Production-equivalent `None` resolver used by tests |
| `resolve_proxy_destination_with` | `:776-800` | Deadline-bounded resolution shared by both transports |
| `handle_proxy_conn` | `:896-1144` | CONNECT/plain-HTTP dispatch, port gate, 403 writes, tunnel caps, budget accounting |
| CONNECT resolution/dial | `:971-995` | Resolve once, pin, `TcpStream::connect(addr)`, end-to-end TLS tunnel |
| Plain-HTTP resolution/dial | `:1055-1080` | Same resolve/pin/dial path; absolute-form only, GET/HEAD |
| `start_proxy_with` / `start_proxy` | `:1146-1186` | Per-connection resolver wiring; production `None` |
| Production `run` proxy policy | `:1334-1390` | Fixed `[80,443]`, `disable_websocket: true`, `enable_ssrf_filter: pinned`, `accept_invalid_certs: false`, proxy URL, pre-dispatch policy |
| New tests | `:1838-2153` | Resolver sequence, CONNECT/plain rebinding, no-upstream-pooling |
| Existing loopback/port/cap tests | `:1788-1836`, `:2155-2560` | Real loopback denial without dialing, allowlisted tunnel, port gate, connection cap |

Vendored context: `client.rs:268-271` documents the reqwest TOCTOU limitation; `:301-321` is the custom redirect hook that calls `check_url_ssrf` and the bridge policy; `:360` is the pre-dispatch SSRF check; `:1064-1068` exposes `raw_client`, and `:1069+` confines its use to `#[cfg(test)]`. `ip_filter.rs:263-275` documents the DNS precheck/TOCTOU window and suggests a pinning connector; the bridge proxy supplies that pin at connection time.

## Path inventory and DNS/connection lifecycle

| Path | Transport | Policy / DNS point | Budget / reuse | Status |
|---|---|---|---|---|
| Navigation, redirects, scripts, styles, fonts, frames, Fetch/XHR | vendored `HttpClient` → bridge proxy | pre-dispatch policy + redirect hook; proxy resolves once per connection, classifies all addresses, dials pinned IP | shared attempt ledger; no upstream pool | ENFORCED (source); runtime pending CI |
| CONNECT tunnel | proxy blind byte pipe to pinned IP | proxy host/port/pin at CONNECT; TLS verified end-to-end by browser | tunnel cap + shared budget; no tunnel cache | ENFORCED (source); rebinding fixture new |
| Plain HTTP absolute-form | proxy forward to pinned IP | same `_with` resolver after this change | per-request forward cap + shared budget; no upstream pool | ENFORCED (source); rebinding fixture new |
| WebSocket | disabled (`disable_websocket`) | no native socket path | n/a | BLOCKED/intentional |
| Workers/service workers | not registered | no network path | n/a | BLOCKED/intentional |
| Module/dynamic imports | rejected pre-fetch | no network path | n/a | BLOCKED/intentional |
| Non-HTTP(S) top-level schemes | rejected by request validation | no DNS/connect | n/a | DENIED |
| `raw_client` | test-only accessor in vendored client | no production caller | n/a | GUARDED by test-only scope; future production use would bypass wrapper and needs review/CI |

Lifecycle per connection: read request head → method/path/scheme check → parse authority/URL → resolve once → reject empty/blocked/mixed in pinned mode → dial the pinned `SocketAddr` (no second lookup) → for CONNECT send `200` and tunnel bytes with caps; for HTTP forward the request with `Connection: close` and caps. Redirects create new connections/hops and re-run the policy; an existing tunnel is not reused for a new destination because there is no upstream/tunnel cache.

## New regression fixtures

| Test | Lines | Proves | Mock scope |
|---|---|---|---|
| `resolver_sequence_blocks_rebound_private_answer` | `:1838-1882` | public → private → mixed answers: first pinned resolution succeeds, later private and mixed answers are denied; call count is 3 | DNS answers only; classification/pin/dial code is production |
| `proxy_rebind_second_connection_is_blocked_without_dialing` | `:1884-1972` | real proxy handler: first CONNECT observes a public answer; second CONNECT to the same hostname observes loopback, gets 403, and the loopback origin sees 0 connections | DNS answers only; proxy handler, classification, dial, and 403 are real |
| `proxy_plain_http_rebind_second_request_is_blocked_without_dialing` | `:1974-2059` | same rebinding through the plain-HTTP absolute-form path; second request 403 and zero loopback dials | DNS answers only; proxy plain handler is real |
| `proxy_plain_http_uses_separate_upstreams_per_destination` | `:2118-2153` | two plain destinations through the proxy each get their own upstream connection (1 accept each), proving no cross-destination pooling/reuse | real proxy/plain handler and real loopback origins; resolver maps both names to loopback |

The first public dial in the end-to-end rebinding tests is intentionally not awaited; it cannot produce a loopback hit, and the proxy server teardown aborts it. The no-pooling test asserts one accept per destination for two plain destinations, so a cross-destination upstream reuse would be visible as a missing accept. The real-loopback denial test at `:1788` separately exercises literal loopback through the real handler with zero dials. The seam is not exposed to the Node protocol; production passes `None`.

## Existing preservation coverage

- Real loopback denial without dialing: `:1788-1836`.
- Allowlisted loopback tunnel and echo: `:2155-2252`.
- Non-allowlisted port denial without dialing (CONNECT and plain HTTP): `:2254-...`.
- Connection cap (third CONNECT 403): `:2524-...`.
- Classifier shared vectors and blocked/allowed IP tables: `:1742-1836` region and `docs/security/ip-classification-vectors.json`.
- TLS self-signed refusal in the real-binary suite: `apify/tests/browser-security.test.ts:574-581`.
- Budget counters/deadline/failure latch: `apify/browser/src/main.rs:447-594` and unit tests around `:1551-1740`.
- Gate 1 network-budget evidence: `openspec/changes/production-grade-dynamic-runtime/evidence/gate-1-network-budgets.md`.

## Local verification results

| Check | Command | Result | Note |
|---|---|---|---|
| Root lint | `npm run lint` | exit 0, 15 pre-existing infos | Infos in `src/security/authorization.ts` (`useLiteralKeys`) and tests (`useTemplate`); no errors/fixes applied |
| Root typecheck | `npm run typecheck` | pass | `tsc --noEmit` |
| Apify build | `npm run build` | pass | `dist/main.js` 1.9 MB |
| Apify typecheck | `npm --prefix apify run typecheck` | pass | `tsc -p tsconfig.json` |
| Root tests | `npm test` | 33 files, 355 passed, 0 failed, 0 skipped (11.54s) | Non-bridge suite |
| Apify tests | `npm --prefix apify test` | 116 passed, 41 skipped, 2 failed suites (157 total) | Failures are cgroup preflight: `spawnSync sudo ENOENT` with cgroup v2 present but no delegation; environmental, not assertions. Bridge-dependent suites skip without a built binary. |
| Rust fmt/Clippy/build/test | `cargo ...` | NOT RUN | No cargo/rustc/rustfmt; CI authoritative |
| Real-binary browser-security 26/26 zero skips | `npm --prefix apify test` browser lane | NOT RUN / SKIPPED | No bridge binary; CI authoritative |
| Image rebuilds/Trivy/container checks | Docker/Podman | NOT RUN | No Docker/Podman; CI authoritative |
| Tested-binary SHA-256 | build artifact | NOT OBTAINED | No build; Gate 1 digest applies only to the prior base, not this head |

A Node delimiter-balance scanner over the edited Rust file reports balanced braces/parentheses/brackets outside strings/comments. This is a structural sanity check, not a compile or type check.

## Reproduction

```bash
# Local (non-Rust) checks available in this sandbox
npm run lint
npm run typecheck
npm run build
npm --prefix apify run typecheck
npm test
npm --prefix apify test

# CI-authoritative Rust/checks (blocked locally)
cargo fmt --check --manifest-path apify/browser/Cargo.toml
cargo clippy --locked --all-targets -- -D warnings --manifest-path apify/browser/Cargo.toml
cargo build --release --locked --manifest-path apify/browser/Cargo.toml
cargo test --release --locked --manifest-path apify/browser/Cargo.toml
# plus the verify workflow's browser-security, image-build, Trivy, and container lanes
```

## Unresolved blockers and limitations

- No Rust toolchain: the new seam/tests are not compiled or executed; type errors, Clippy lints, fmt diffs, and test results are unverified locally. CI must run the locked commands and the new fixtures.
- No Docker/Podman: image rebuilds, Trivy scans, and container/cgroup checks are not run; the two Apify cgroup suites fail locally only because `sudo` is unavailable and cgroup delegation is absent.
- No bridge binary: the real-binary browser-security 26/26 zero-skip floor and TLS/browser fixture runtime results are not locally established; CI must run them on the final head.
- No tested-binary SHA-256: the new head has not been built; the Gate 1 digest is not a digest for this head.
- Trusted local HTTPS is not implemented. It would require a vendored trust-store expansion and owner approval; the existing self-signed refusal test preserves verification but does not exercise a trusted CA handshake.
- OS/hosted egress independence is Gate 8 and is not claimed here.
- `raw_client` is test-only in the vendored client; a future production caller would bypass the policy wrapper and must be rejected by review/CI. This change adds no such caller.
- The end-to-end rebinding tests do not await the first public dial; they prove the second new connection is denied with zero loopback dials. The no-upstream-pool/no-tunnel-reuse property is source-verified (new connect per request/tunnel, no cache) and covered by the existing connection-cap test; a blind-tunnel reuse test would require an allowlisted origin that itself relays to a blocked destination, which is outside this proxy's dial policy.
- The DNS seam is test-only and not exposed to operators; production behavior is the previous `lookup_host` path.

## Decision

Proceed to a draft PR and CI verification. If CI runs the locked Rust commands and the new rebinding fixtures plus the existing browser-security suite with zero skips, K-01 can be closed for the bridge profile on that evidence. Until then, the verdict is **source-closed, runtime-pending-CI**; hosted/OS egress and production dynamic enablement remain blocked/out of scope. No merge, deploy, publish, or dynamic enablement is performed by this change.