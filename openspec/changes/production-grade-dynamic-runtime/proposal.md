# Proposal: Production-grade dynamic runtime

## Why

The current `main` implementation already contains a static-first hybrid path, a pinned OxiBrowser/Boa bridge, an enforcing local proxy, a browser request-policy hook, native WebSocket disablement, and strict per-attempt cgroup code. Those are meaningful controls, not proof of production readiness. The audited source still documents arbitrary-destination rendering as no-go; no hosted Apify containment evidence is in the repository; browser network accounting has per-connection/per-response ceilings rather than a demonstrated whole-attempt transfer budget; compatibility evidence is not a representative framework qualification suite; and the REST/MCP contract does not expose the proposed `static | auto | dynamic` request modes or readiness controls. Snapshot storage and quotas are process/instance-local.

This change closes those gaps in an evidence-driven sequence. It does not relabel OxiBrowser or enable unrestricted rendering. Every dynamic release stage remains disabled unless its exact network, isolation, compatibility, operational, and owner-approval gates pass.

## What Changes

- Establish and keep a source-referenced baseline of the latest `main` implementation, security boundary, test evidence, and hosted-validation gaps.
- Specify a single, mandatory browser transport policy covering every supported outbound path before TLS, with pinned DNS results, per-hop redirect and robots checks, strict methods/ports/hosts, credential isolation, global request/byte budgets, and fail-closed handling. Unsupported paths are disabled.
- Qualify the pinned OxiBrowser + Boa runtime against deterministic framework and browser-API fixtures; publish an explicit supported/unsupported API matrix rather than claiming full browser compatibility.
- Define compatible `static`, `auto`, and `dynamic` rendering semantics across REST, MCP, and Batch Actor, bounded readiness/deadline behavior, consistent result/error metadata, and shared post-render extraction.
- Verify hard execution limits and fresh-context cleanup in the actual deployment environment; decide persistence and distributed quota scope from measured topology needs.
- Add adversarial security and reliability evidence, staged rollout/kill-switch and rollback procedures, and operational SLOs. Stable promotion remains a separate explicit approval gate.

## Capabilities

### New capabilities

- `browser-network-containment`: mandatory destination and egress controls for the browser transport.
- `javascript-compatibility`: measured, reproducible OxiBrowser/Boa compatibility boundaries.
- `bounded-browser-execution`: bounded execution, process lifecycle, per-request context isolation, and telemetry.
- `unified-rendering-contract`: consistent rendering request/result semantics across public interfaces.
- `durable-runtime-state`: evidence-based persistence, quota, and lifecycle guarantees for the supported deployment topology.
- `dynamic-runtime-qualification`: security, compatibility, hosted, reliability, rollout, and rollback release gates.

## Out of Scope

- Production deployment, paid hosted load/soak testing, public beta, Store publication, and release promotion without explicit authorization.
- Browser credentials, logged-in sessions, payment actions, CAPTCHA solving, or arbitrary page-controlled side effects.
- Adding Chromium, Playwright, Puppeteer, Redis, PostgreSQL, Kubernetes, or another external service without a documented necessity and approval where required.
- Weakening static-path controls or silently converting a security rejection into a dynamic attempt.

## Impact

Expected impact is primarily in `apify/browser`, `apify/src`, shared `src` API/schema/pipeline/security/storage code, tests, CI, deployment configuration, and operator documentation. The existing static extraction path remains the default and must remain independently buildable and usable. Upstream OxiBrowser stays pinned; any necessary vendor patch must be minimal, license-noticed, regression-tested, and accompanied by rollback and upstream-contribution notes.
