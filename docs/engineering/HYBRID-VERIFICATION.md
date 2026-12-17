# Hybrid Runtime Verification (Phase 1–7)

Date: 2026-12-15 · Branch: `arena/75145da2-edgereader` · CI run: `49961807596`
(all 4 jobs green) · OpenSpec change: `hybrid-runtime-completion` (validated 4/4).

## 1. Scope and profiles

Two independently buildable runtime profiles in `apify/Dockerfile`:

| Profile | Base | Contents | Default |
| --- | --- | --- | --- |
| `runtime-static` | `node:24-bookworm-slim` | Node 24 + static EdgeReader only; no browser code, binaries, or system libraries | **yes** |
| `runtime-hybrid` | `node:24-bookworm-slim` | static runtime + Rust OxiBrowser bridge (`cargo build --locked --release`, pinned deps) | opt-in |

Both run as `USER node` (non-root). The static `input_schema.json` enum remains
`["static"]`; hybrid mode is validated in code at the hybrid entrypoint.

## 2. Gate 1 — resource isolation (cgroup v2)

- Delegation recipe verified in the real environment: `memory.max` enforced
  (OOM at a 32 MB limit), the allocating process only was killed, the parent
  survived, and the cgroup directory was removable.
- Per-attempt cgroup lifecycle implemented (`apify/src/browser-cgroup.ts`):
  create → attach bridge (+descendants) → memory.events snapshot → teardown on
  completion/timeout/cancel/crash; stale cgroups from crashed runs are swept at
  hybrid startup.
- Process-group cleanup (`apify/src/browser-bridge.ts`): on gpid, waits for the
  whole group to be gone before teardown (SIGTERM → SIGKILL escalation); a
  hanging bridge plus its descendants are killed at the deadline.
- Fail-closed: unusable cgroup root → `ISOLATION_UNAVAILABLE`, gate refuses to
  enable, hybrid entrypoint rejects startup — **no silent RSS-only downgrade**.
  RSS-only appears only in the explicitly marked fixture test
  (`EDGEREADER_BROWSER_RSS_FIXTURE`), never in production paths.
- Node survival: browser OOM produces a structured per-URL result
  (`RESOURCE_LIMIT_EXCEEDED`); the Node parent keeps running (batch continues).

## 3. Phase 3–4 — hybrid entrypoint and REST/MCP fallback

- Hybrid entrypoint `apify/src/hybrid.ts` → `runHybridBatch` (sequential, one
  structured result per URL, Dataset output, batch never aborts); static
  `main.ts` unchanged.
- Startup validation: gate env, isolation mode, allowlist/pinned host
  requirements — invalid config is rejected before any URL is processed.
- Shared pipeline fallback: static extraction first; the browser runs only
  after a successful static extraction with `LOW_CONFIDENCE`, never after a
  security denial (SSRF/robots/egress/single-label results pass through
  unchanged); browser failure/timeout returns the static result with the
  existing limitation-marker semantics. Auth, rate limits, snapshot ownership,
  expiration and authorization rules apply unchanged (no new snapshot store or
  token path).
- `/v1/capabilities` reports hybrid availability from gate + isolation state
  (not mere env presence). REST `/v1/open` and MCP `edge_open` request/response
  shapes unchanged.

## 4. Phase 5 — network security

- Pre-TLS mediation: bridge navigation and subresource requests traverse the
  enforcing OxiBrowser proxy before TLS; connection-time IP validation on every
  CONNECT (DNS-rebinding and post-resolution escapes covered by tests).
- Robots enforced on redirects and subresources; unknown origins denied
  (`POLICY_DENIED`); no credential forwarding to non-matching hosts.
- Arbitrary-destination execution remains default-off and fail-closed until all
  security gates pass.
- Dependency audit: **no Chromium, Playwright, or Puppeteer** in any manifest or
  lockfile (root + apify); `scripts/no-browser-deps.test.mjs` 5/5.

## 5. Test evidence (actual counts — skips identified)

| Suite | Local (no cargo/docker) | CI run 49961807596 |
| --- | --- | --- |
| Root tests | 341/341 passed, 0 skipped | node-api job green (includes 94-test security suite) |
| Security suite | 94/94 passed, 0 skipped | 94/94 |
| Apify tests | 132 tests: **118 passed, 14 skipped** (CI-only real-bridge + fixture-RSS) | **132/132 passed, 0 skipped** |
| Rust bridge binary | not buildable locally (no cargo) — CI-only | release build + **18/18 passed** |
| Container/adversarial | not buildable locally (no docker) — CI-only | static exclusion, non-root, memory policy, policy-denied, benchmarks all green |
| Lint / typecheck | 0 errors, 13 infos / clean | document + node-api jobs green |

Skipped tests are CI-only (they require the Rust bridge, cgroup delegation, or
container runtime); they are never counted as passed locally.

## 6. Benchmark — 100 controlled attempts vs baseline (PR #30)

Run in the hybrid container under both cgroup limits (CI annotations
`CI-EVIDENCE bench 256MiB/512MiB summary`):

| Metric | Baseline (PR #30) | 256 MiB cgroup | 512 MiB cgroup |
| --- | --- | --- | --- |
| Outcomes | 70 ok / 10 RESOURCE_LIMIT / 10 NAVIGATION_FAILED / 10 TIMEOUT | **70/10/10/10 (identical)** | **70/10/10/10 (identical)** |
| ok latency p50 | 72 ms | 50 ms | 50 ms |
| ok latency p95 | 110 ms | 81 ms | 80 ms |
| ok latency p99 | — | 83 ms | 81 ms |
| Peak bridge RSS | 197.4 MiB | 73.1 MiB | 72.9 MiB |
| Simultaneous peak | — | 140.4 MiB | 141.1 MiB |
| Node parent VmHWM | — | 71.1 MiB | 70.4 MiB |
| cgroup peak / oom_kill | — | 70.8 MB / **0** | 70.7 MB / **0** |

Per-path behavior: `/bigdom` → `RESOURCE_LIMIT_EXCEEDED` at ≈68–73 MiB (fast);
`/redirect-away` → `NAVIGATION_FAILED` ≈12 ms; `/no-response` → `TIMEOUT`
(≈10 s); `/hang` → contained `ok` (harness-level kill) ≈51 ms.

**Conclusion:** outcome distribution identical to the prior baseline, latency
improved (p50 72→50 ms), peak bridge memory reduced 2.7× (197.4→≈73 MiB), zero
OOM kills in both limits; 256 MiB is sufficient for the supported workload
(peak simultaneous ≈141 MiB).

## 7. Release verdicts

- **static: GO** — default profile, no browser code, static-release check green.
- **hybrid fixture: GO** — gate-enabled, cgroup-verified, deterministic fixtures.
- **arbitrary-URL hybrid: NO-GO** (OpenSpec `ox-3` security limitation) — remains
  disabled until the external arbitrary-destination security gates pass; this
  change does not lift it.

## 8. Evidence locations

- CI run: `49961807596` (jobs: Document `153998647424`, Node API
  `153998647738`, Actor `153998647935`, Container `153998647892`).
- Check annotations titled `CI-EVIDENCE …` (rust tests, apify tests (real
  bridge), bench summaries) — API-paginated, complete test tails.
- Artifacts: `actor-lane-evidence`, `benchmark-evidence` (uploaded from the
  workflow; download requires authenticated blob access).
- Gate 1 earlier runs: `49858232274`, `49862150430`; earlier iterations
  `49846055610`, `49852312088` (containment-limit false positives, fixed).
