# OX cycle-2 — OX-1 acceleration A/B + instrumented split (experimental)

Status: EXPERIMENTAL research artifacts only. Zero production files changed
(`git status` clean on session branch; all builds in isolated scratch copies).
Base SHA (verified): `035c167029ca7b68c720f5fa8cd02e8cae9a4000`
(main after PR #29 merge; consolidation `819d121` in history).
Continuation of PR #30 (`research/oxibrowser-runtime-profile`), whose
FINDINGS promised strip/LTO candidates and an instrumented split "when
attached" — this cycle attaches them with measurements.

Distinguish: **historical** = PR #30 figures (different host). **New** =
measured here (2-core cloud microVM, 8 GiB, Rust 1.96.0, `--locked`,
localhost fixtures, 100 attempts/variant, failures included in stats).

## Reproduction of PR #30 baseline (new evidence)

Stock release profile reproduced PR #30's deterministic outcome
distribution exactly: ok 70 / RESOURCE_LIMIT_EXCEEDED 10 /
NAVIGATION_FAILED 10 / TIMEOUT 10, bridge peak 197.3 MiB (PR30: 197.4).
ok p50 54 ms here vs 72 ms on PR30's host — host difference, not a code
change. Bigdom fixture: ~2.4 s / 197 MiB every attempt (all 10 rows).

## OX-1 A/B table (100 attempts each, this host)

| Variant | Binary bytes | ok p50 | ok p95 | ok p99 | ok mean | Peak bridge | Outcomes |
|---|---|---|---|---|---|---|---|
| baseline (opt-level=3) | 59,782,040 | 54 ms | 83 ms | 90 ms | 57.3 ms | 197.3 MiB | 70/10/10/10 |
| stripped (`strip` copy) | 47,739,248 (−20.1%) | 52 ms | 80 ms | 85 ms | 55.8 ms | 197.2 MiB | identical |
| LTO (thin, cg=1, strip, panic=abort) | 35,216,072 (−41.1%) | 50 ms | 77 ms | 132 ms* | 54.3 ms | 190.7 MiB | identical |

\* p99 includes one slow ok attempt in the LTO run — retained, not discarded.
Raw per-attempt rows: `bench-baseline.json`, `bench-stripped.json`,
`bench-lto.json` (from PR #30's `scripts/browser-benchmark.mjs`, unchanged).

Acceptance rule (PR30): adopt only on measured win + identical distribution
+ tests green. LTO variant: −7% ok p50, −7% p95, −3% peak, −41% size,
identical distribution, cargo 11/11, apify browser suites 31/31, full apify
suite 92/92 on this binary. **Candidate accepted for owner review**
(`lto-strip-profile.patch`). Caveats, explicitly:
- `panic = "abort"`: an upstream panic now SIGABRTs the one-shot bridge
  instead of unwinding. At the adapter boundary both surface as INTERNAL
  (empty stdout → parse failure path in `browser-adapter.ts`); the Node
  service is subprocess-isolated either way. If the owner prefers unwinding,
  drop that one line and re-measure (size will grow; not done here).
- Latency deltas are single-host, single-run-per-variant; treat p50/p95
  deltas as directional. Size/peak deltas are structural.

Build times (this host): baseline 14m19s, LTO 12m27s (plus ~4 min test-binary
link for `cargo test --release` under cg=1+LTO). CI budget implication noted.

## Instrumented split (new: `profile-instrumented-n25.json`, n=25/scenario)

Bridge stderr marks (µs since `run()` entry; patch in
`timing-instrumentation-v2.patch`, scratch-only, stdout untouched):

Hydrated e2e p50 45 ms decomposes as:
- process spawn → `run()` entry (inferred tail): ~5 ms
- → proxy_started: <1 ms
- proxy → browser_new: 2 ms
- browser_new → session_new: **15 ms** (session/JS-context init)
- session → navigated: **23 ms** (fetch via proxy + parse + DOMContentLoaded JS)
- navigate → snapshot_done: <1 ms
- snapshot → serialized: <1 ms

Fixed startup+init ≈ 22 ms of 45 ms (~49%) — confirms PR30 bottleneck #1.
Large-text (100 KB article text): serialize segment still <1 ms p50/p95.
Bigdom (30k JS divs → RESOURCE_LIMIT_EXCEEDED): navigate **1,994 ms** +
snapshot **198 ms**, peak 197 MiB — confirms PR30 bottleneck #2: cost is
upstream JS DOM construction + snapshot materialization, before the bridge
serializer runs. Denied-pinned: e2e p50 25 ms (no navigation).
Hang (`while(true)`): loop-capped, e2e p50 77 ms, no orphan observed.

## OX-2 serializer micro-opt: REJECTED with evidence

Pre-registered gate: pursue only if serialize ≥5% of hydrated e2e.
Measured: <1 ms of 45 ms (2%), and <1 ms on the 100 KB large-text fixture.
Candidate (buf preallocation, Close-tag clone/`format!` removal, attr-vec
fast path) would save <1 ms while touching a security-audited serializer —
**rejected**. The bounded serializer in `main.rs:623` already pre-checks
byte/node/depth budgets before appending; no unbounded intermediate found
there. The unbounded-ish cost is upstream `DomSnapshot` materialization
(bigdom 197 MiB / snapshot 198 ms) — fixing that needs a core-side
node-construction budget in vendored oxibrowser-core (PR30 already flags
this as a future vendor patch). Not attempted this cycle: it changes
upstream JS/DOM semantics and belongs in its own reviewed patch series.

## Security findings (delta from PR30: none new, one note)

- No containment change: enforcing proxy, pinned dialing, port gate
  [80,443], WebSocket removal, TLS verification on — all as documented in
  `apify/browser/src/main.rs` header. CONNECT-interior invisibility (G3)
  remains the blocking residual; arbitrary-destination browser execution
  remains NO-GO and fixture/allowlist-gated by default.
- Profile patch touches no security logic. `strip = true` removes symbols
  only. `panic="abort"` note above.
- Bench fixtures are loopback-only; no external network was used for
  browser traffic (toolchain/deps fetch excluded).

## Verification (exact commands in COMMANDS.md)

- Root: lint ✓ typecheck ✓ **328/328** ✓ security **89/89** ✓
  node/transport/policy lanes ✓ build ✓ static-release check ✓
- Apify: typecheck ✓; suite 79 pass + 13 skip without binary (skips are
  `skipIf(!BRIDGE_PRESENT)` in `browser-security.test.ts` — NOT counted as
  passed); with baseline binary browser suites **31/31**; with LTO binary
  full suite **92/92**; stripped binary browser suites **31/31**.
- Rust (scratch, `--locked`, 1.96.0): baseline cargo test 11/11; LTO 11/11.
  Note: `classifier_matches_shared_vectors` needs repo layout
  (`../../../docs/security/ip-classification-vectors.json`) — scratch copies
  must preserve depth or copy the vectors file (done here).

## Gates (production browser activation)

G1 ✓ fixtures · G2 ✓ serializer (upstream snapshot cost noted) ·
G3 ✗ CONNECT-interior · G4 ✓ proxy+pinned · G5 ✗ browser tier does not
consult robots (static gate only; hybrid unreachable in production) ·
G6 ✓ per-attempt process (rlimit/CPU budget still absent — container
cgroup backstop only) · G7 ✓ builds (LTO candidate measured above) ·
G8 ✓ no static regressions this cycle · G9 ✓ reproducible perf (this doc) ·
G10 ◐ experimental image target exists in Dockerfile; NOT rebuilt (no
docker in this environment) · G11 ✗ hosted validation not authorized ·
G12 ✗ production activation not authorized.
**Verdict: NO-GO for production browser activation** (unchanged).
GO (experimental only) for applying `lto-strip-profile.patch` behind owner
activation on a `build/experimental-hybrid-image`-style branch.

## Remaining blockers / next independent tasks

1. Upstream core-side DOM-node budget (OX-2 follow-up): thread
   `max_dom_nodes` into vendored oxibrowser-core DOM creation so bigdom-class
   pages abort during construction, not after 197 MiB snapshot. Own patch
   series + fixture tests; measure navigate-segment and peak reduction.
2. Session-init cost (15 ms of 45 ms hydrated): inspect vendored
   `Session::new` / JS context creation for lazy-init wins that do not
   weaken isolation (no process reuse without proof).
3. G10: rebuild experimental `runtime` image target where docker exists;
   record size/cold-start; confirm default `runtime-static` still excludes
   the bridge (script `check-static-release.mjs` already guards the TS side).
4. G5 design: robots consultation for browser tier (fetch robots via static
   transport before escalation; hybrid router already gates on static
   success, but browser subresources are not robots-checkedsite-wide).

Historical vs new: PR30 numbers are cited as historical; every number in
the A/B table and split above was measured this cycle on the stated host.
Nothing here is production-enabled.
