# Design

## Baseline and evidence boundary

The baseline is upstream `main` at `e712c64d004e303839c1d958663bbc2406cc309e` (retrieved 2026-12-17 UTC). This active work branch is based on `9bd06ead10cc144ead8208661c11b50ef9ce54c7`, which is not that latest `main`; the audit therefore reads the fetched `main` tree without switching branches or representing its files as present on this work branch. Source inspection and repository test definitions are evidence of implementation intent/coverage, not fresh successful test runs or hosted verification. See `evidence/gate-0-baseline.md`.

The existing `openspec/config.yaml` uses `schema: spec-driven`; changes use `.openspec.yaml`, `proposal.md`, `design.md`, `tasks.md`, and `specs/<capability>/spec.md`. This change follows that convention.

## Existing architecture (observed)

- Static extraction is the default Node 24/Apify path. Shared URL policy, robots, native Node transport, document processing, and REST/MCP pipeline are under `src/` and `apify/src/`.
- Dynamic execution is a separate optional hybrid Actor/server profile. The Node adapter starts one Rust bridge subprocess per attempt with a minimal `PATH` environment; the Rust bridge creates one OxiBrowser session and serializes bounded DOM output. Dynamic HTML returns through the shared `processDocument` core.
- `apify/browser/Cargo.toml` pins OxiBrowser `b6a591efb3f66eff0343dcb7bc460d0206a05388` (v0.28.0) and Cargo.lock resolves Boa `boa_engine` 0.24.1. OxiBrowser core/render are locally vendored for a documented WebSocket-disable patch; upstream license is MIT and the project bridge is Elastic-2.0.
- Dynamic activation is operator-configured and host-allowlisted. Actor mode names are `static | hybrid`; auto-escalation is only after successful low-confidence static extraction. `src/routes/open.ts` and the MCP open tool share the server pipeline; they do not accept the proposed render mode/readiness contract.
- Resource isolation code requires cgroup v2 for supported runs, creates one cgroup per attempt, caps memory and swap, kills descendants, and latches closed on cleanup failure. CI builds and exercises containers. No evidence inspected establishes these controls under an actual hosted Apify deployment.
- Snapshots use single-process SQLite. The store explicitly documents that it is not shared across instances and snapshots are not guaranteed to survive container replacement. Rate limiting is in-memory per Node process/isolate.

## Decisions

1. **Contain transport before promotion.** Keep the existing bridge-local proxy and OxiBrowser `RequestPolicy` boundary as candidates, not assumptions. Trace all browser-issued requests to the hook, test it against direct and adversarial requests, and patch the smallest pinned upstream surface if any supported mechanism bypasses it. The proxy's CONNECT tunnel alone is not accepted as HTTPS request inspection.
2. **Default-deny unsupported traffic.** Permit only canonical `http`/`https`, explicitly configured hosts, approved ports, GET/HEAD, validated DNS addresses, and the shared robots policy. Validate every redirect and frame/resource/fetch hop. WebSockets remain disabled. Disable any worker/service-worker or other mechanism whose network path is not proven to traverse enforcement.
3. **Use an independent hosted boundary.** Keep per-attempt cgroups as a defense-in-depth control. Require a platform/OS egress boundary where available; otherwise keep production dynamic execution disabled or move it to a separately approved isolated worker. Local cgroup tests do not establish Apify-hosted enforcement.
4. **Keep per-request isolation.** One fresh bridge process/context per unrelated request; no shared browser state or credentials. Enforce the absolute deadline in the supervisor and resource limits at the OS, bridge, DOM, network, and serialization layers. If any limit cannot be established, fail closed and preserve a valid static result only for an automatic fallback outcome.
5. **Unify contracts without conflating modes.** Introduce `static`, `auto`, and `dynamic` at the public API boundary while preserving legacy behavior during migration. `static` never launches JS; `auto` runs static first and escalates only by a documented confidence rule; `dynamic` requests execution but remains subject to destination policy and operator gates. All interfaces call one rendering/extraction service.
6. **Bound readiness.** Treat readiness as a bounded condition within a single absolute deadline. Support DOM-content-loaded, DOM-stable, bounded network-idle, and selector readiness only if the selector API itself is safely bounded. Never use infinite waits or an arbitrary delay as the primary signal.
7. **Defer infrastructure expansion.** Keep SQLite/in-memory quota behavior only for explicitly single-instance deployments. Before adding durable database or distributed limiter dependencies, collect deployment-topology requirements and compare Apify-native storage, PostgreSQL, and the current local model for atomicity, expiry, continuity, concurrency, recovery, operations, and cost. No multi-instance guarantee is implied by local tests.
8. **Separate release profiles and rollback.** Static-only remains the safe rollback/default. Dynamic rollout advances through internal fixtures, explicitly allowlisted destinations, authorized private beta, limited production traffic, and broader availability only after each gate and owner approval.

## Network path inventory to validate

Current source routes navigation and redirects through OxiBrowser's `HttpClient`; its `RequestPolicy` is called before dispatch and in redirect handling. Subresource loading and the JS fetch/XHR bridge use the same client/session network layer in vendored `session.rs`/`network/client.rs`. The browser config uses the local bridge proxy; pinned mode resolves at the proxy, validates all returned addresses, and dials an IP. HTTPS uses CONNECT with TLS verification configured (`accept_invalid_certs: false`); the proxy cannot inspect encrypted request content. The policy hook, not CONNECT inspection, must enforce encrypted request method/URL/headers/robots. The vendored patch disables WebSocket construction and its bridge thread.

The audit has not proven every path involving iframes, imports, workers, service workers, browser-internal schemes, redirects with edge-case methods, or future upstream additions. Those remain explicit qualification targets. Existing source indicates a connection-count cap (256), per-connection tunnel/request byte caps, per-response body cap, and bridge DOM/output limits; it does not establish a single cumulative byte/request budget across every HTTP exchange in one browser attempt. This is a Gate 1 blocker until tests and implementation demonstrate bounded aggregate accounting.

## Security and operational invariants

- A single reproducible critical egress bypass blocks all dynamic promotion.
- No browser request receives API keys, service secrets, caller cookies, or authenticated sessions. No sensitive page content or credential values enter default logs.
- No resource exhaustion, deadline, serialization, or cleanup failure may be reported as successful dynamic output.
- A stable-render claim requires framework fixtures, shared-core correctness checks, explicit unsupported API documentation, and verified hosted evidence.
- Dynamic kill switch and static-only rollback must be operator-actionable and tested before any production traffic.

## Migration and rollback

1. Add optional `render` and readiness fields with backwards-compatible defaults only after schema and caller compatibility tests pass; preserve existing request fields and response behavior for legacy clients.
2. Keep current Actor `static | hybrid` compatibility during migration; map it explicitly to the new service contract and document deprecation only after REST, MCP, and Batch parity tests pass.
3. Store `renderMode`, execution status, fallback status, and safe metrics additively; old snapshots remain readable. Any storage migration must be append-only and tested against old data, restart, expiry, and authorization ownership.
4. Gate new behavior behind a server-controlled feature flag and explicit host allowlist. Default is static-only. Roll back by disabling dynamic execution and serving the existing static path; do not delete stored snapshots as part of rollback.
5. Never promote by merely changing labels, defaults, Actor metadata, or advertised capability values. Revert the dynamic release profile if any containment, isolation, compatibility, or cleanup gate regresses.
