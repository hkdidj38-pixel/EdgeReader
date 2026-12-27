# Proposal: OxiBrowser network kernel — connection-time SSRF regression closure

## Why

Gate 1 established an in-process enforcing proxy as the browser's only configured
egress and verified per-attempt budgets and process containment. The K-01
connection-time contract still lacked deterministic proof for DNS rebinding,
mixed public/private answers, plain-HTTP versus CONNECT path parity, and TLS/budget
preservation. The vendored client documents a TOCTOU window; the bridge proxy is
the boundary that resolves once, classifies every address, and dials a validated IP.
This change closes that evidence gap with the smallest auditable change: a
test-only DNS answer seam in the project-owned bridge, routing the plain-HTTP path
through the same resolve/classify/dial-IP path as CONNECT, and regression tests. It
does not weaken policy, fork OxiBrowser, add dependencies, enable arbitrary
destinations, or change the static path.

## What Changes

- Add a test-only `DestinationResolver` seam to the bridge proxy. Production passes
  `None` and retains the system `lookup_host` path; the seam exists so rebinding
  answer sequences can be exercised deterministically without changing production
  resolution or policy.
- Route plain-HTTP absolute-form requests through `resolve_proxy_destination_with`
  (the same seam CONNECT uses), so both transports share one resolve-once,
  classify-every-address, dial-validated-IP implementation.
- Add Rust regression tests: a resolver sequence (public answer, then private
  answer, then mixed public/private), end-to-end CONNECT/plain-HTTP rebinding
  tests where the second connection is denied with zero loopback origin dials,
  and a plain-HTTP no-upstream-pooling test where two destinations each receive
  their own upstream connection.
- Add this OpenSpec change and evidence. No vendored OxiBrowser edit, no TypeScript
  or static-runtime edit, no new runtime dependency, no Chromium/Playwright/
  Puppeteer, and no permanent browser fork.

## Capabilities

### New Capabilities

- `browser-network-kernel`: connection-time address enforcement; DNS rebinding and
  mixed-answer denial; per-connection resolution; no upstream pooling or tunnel
  reuse for a new destination; TLS verification preservation; and Gate 1 budget
  preservation.

## Out of Scope

- OS/hosted egress qualification (Gate 8), trusted local HTTPS trust-store expansion
  (requires owner approval and a vendored patch), dynamic production enablement,
  arbitrary-destination rendering, Chromium/Playwright/Puppeteer, dependency
  upgrades, and a permanent OxiBrowser fork.

## Impact

`apify/browser/src/main.rs` (project-owned bridge) plus this OpenSpec change and
evidence. No vendored OxiBrowser edits and no TypeScript/static runtime edits. Rust
CI must run fmt, Clippy, locked build, and tests; the local sandbox lacks cargo,
rustc, Docker/Podman, and sudo/cgroup delegation, so those are recorded as blocked
with CI as the verification authority.