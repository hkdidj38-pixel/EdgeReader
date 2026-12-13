# OX runtime profile — findings (cycle 1)

Status: EXPERIMENTAL research artifacts only. Nothing here is production
code; production paths on `main` are untouched by this branch. Base:
`035c167` (main after PR #29 merge). Historical benchmark figures from
prior evidence (debug 75/100, release 100/100 claims, ~575 ms debug
median, ~168 MiB sampled RSS) are treated as historical until reproduced
below.

## Reproducible baseline (new evidence, this cycle)

Method: `scripts/browser-benchmark.mjs` (100 attempts, deterministic
mixed workload, VmHWM sampling, failures included in all-attempt stats)
against locally built bridges (Rust 1.96.0, `--locked`), plus
`profile-timing.mjs` scenario isolation (n=10/scenario).

| Build | Outcomes (100) | ok p50 | ok p95 | all p50 | bridge peak max | binary |
|---|---|---|---|---|---|---|
| release (stock profile opt-level=3) | ok 70, RESOURCE_LIMIT 10, NAVIGATION_FAILED 10, TIMEOUT 10 | 72 ms | 110 ms | 73 ms | 197.4 MiB | 58 MiB |
| debug | ok 70, TIMEOUT 20, NAVIGATION_FAILED 10 | 364 ms | 1834 ms | 369 ms | 132.8 MiB | 878 MiB |

Release outcomes exactly match the deterministic expected distribution.
Debug bigdom attempts exceed the 10 s bridge deadline → TIMEOUT instead
of RESOURCE_LIMIT_EXCEEDED (classification difference, same fixture).

Scenario profile (release, n=10): pinned-deny (spawn+init+proxy deny)
p50 37 ms / 26 MiB; hydrated ok p50 72 ms; in-page infinite loop
completes via loop cap p50 113 ms; no-response TIMEOUT exactly 10,014 ms;
**bigdom (30,000 JS-created divs) p50 3,470 ms / 197 MiB** →
RESOURCE_LIMIT_EXCEEDED.

Artifacts: `bench-release-baseline.jsonl`, `bench-debug-baseline.jsonl`,
`profile-release-n10.json` (full per-attempt rows).

## OX-1 bottlenecks (measured)

1. **Process startup + browser init ≈ 35–40 ms median** of the 72 ms
   hydrated p50 (denied-pinned scenario never navigates successfully).
   Instrumented split (proxy/browser/session/navigate/snapshot/
   serialize marks) measured separately — see `profile-instrumented-n10.json`
   when attached. One-shot process-per-attempt makes this a fixed cost
   per escalation; it is the primary latency lever short of process reuse
   (rejected unless isolation can be proven — see gates).
2. **Big-DOM construction dominates worst-case cost**: JS DOM churn +
   upstream snapshot construction, *before* our serializer runs. No
   core-side DOM-node construction budget exists in
   `oxibrowser-core` config (grep-verified); bridge caps apply at
   serialization (20k nodes) and response bytes (1 MiB), after the
   expensive work. Peak 197 MiB here is the 256 MiB container's binding
   constraint.
3. Serialization itself is budget-checked pre-append (byte/node/depth)
   and iterative — not the bottleneck above.

## OX-2 bounded serialization audit

`serialize_bounded` (bridge `main.rs`): iterative stack; byte budget
checked *before* each segment using exact escaped-length accounting
(verified: `&`+4, `<`/`>`+3, `"`+5, byte-accurate for UTF-8); node and
depth budgets checked per entry; output `String` therefore never
exceeds `max_serialized_bytes`. Findings/gaps:

- No separate per-attribute/per-text-node caps beyond the total byte
  budget — a single node is pre-length-checked, so allocation stays
  ≤ budget; acceptable, no unbounded intermediate found in the
  serializer itself.
- The upstream `DomSnapshot` is fully materialized by oxibrowser-core
  before serialization (memory cost paid upstream; see bottleneck 2).
  Candidate (future patch, not applied): core-side node-construction
  budget threaded from the bridge request (`max_dom_nodes`) so JS DOM
  growth aborts early — needs a new vendored patch, carefully tested.
- Limit breach returns a deterministic `RESOURCE_LIMIT_EXCEEDED`
  (no partial/truncated HTML): hybrid router preserves the static
  result — fail-closed and correct for this product; truncation
  metadata is therefore unnecessary on the error path.
- Comment nodes emit raw text between `<!--`/`-->` (upstream semantics);
  downstream shared processor re-parses and sanitizes, so impact is
  limited to odd comment shapes in experimental output.

## OX-3 network containment audit

Enforcing proxy (bridge-local, loopback listener): every browser
HttpClient connection (navigation, subresources, JS fetch/XHR,
redirect hops) re-enters the proxy per connection; resolve-once →
classify every address → dial validated IP (Host/SNI preserved);
plain-http GET/HEAD only with Cookie/Authorization/etc. stripped;
CONNECT tunnels byte-capped both directions; port gate [80,443] in
pinned tier (fixture allowlist exempt by operator config); WebSockets
removed entirely by the vendored patch (no constructor, no dialer
thread); TLS verification never disabled (`accept_invalid_certs:
false`); pinned-tier final-host post-check as defense in depth.

Residual (documented, unresolved by design): inside CONNECT tunnels,
method/headers/cookies/robots of the inner TLS request are invisible
without TLS interception (explicitly not introduced). Plain-http tier
enforces visibly; pinned HTTPS tier enforces destination/IP/port/byte
caps but not inner-request semantics. ⇒ Arbitrary-destination browser
execution remains **NO-GO**; fixture/allowlist-gated experimental use
is the current boundary. No change proposed here strengthens or
weakens that boundary.

## OX-4/5/6 status (existing implementation, verified by inspection)

- Isolation: fresh subprocess per attempt, PATH-only env, no shell,
  stdout cap, SIGKILL deadline, sanitized structured errors; JS loop
  caps (2M iterations) abort hangs without orphan processes (hang
  fixture completes ~113 ms, no leaked child observed in benchmarks).
- Escalation: static-first; browser only on successful LOW_CONFIDENCE
  static results with an explicit server-side gate; never after
  policy/resource/content failures; static result preserved on any
  browser failure. (Production entrypoint does not wire hybrid at all.)
- IPC: versioned single-line JSON, bounded request line (64 KiB) and
  stdout, hard caps (1 MiB / 30 s / 20k nodes / depth 512) clamped
  server-side regardless of request values.

## Optimization candidates (measured separately, this cycle)

- Strip-only binary: size + benchmark in `binary-sizes.txt` /
  `bench-release-stripped.jsonl`.
- Thin LTO + codegen-units=1 + strip profile patch:
  `lto-strip-profile.patch`, results in `bench-release-lto.jsonl`.
  Acceptance rule: adopt only on measured latency/size win with
  identical outcome distribution and cargo tests green.

## Gates (production activation)

G1 correct live DOM ✓ (fixtures) · G2 bounded serialization ✓
(serializer; upstream snapshot cost noted) · G3 network containment
✗ arbitrary destinations (CONNECT-interior invisibility) ·
G4 SSRF parity ✓ proxy+pinned · G5 robots — browser tier does not
consult robots (static gate only; hybrid unreachable in production) ·
G6 isolation ✓ per-attempt process · G7 optimized release build ✓
(builds; LTO candidate pending measurement) · G8 static regressions ✓
(328 root tests, production untouched) · G9 reproducible perf ✓ this
doc · G10 experimental container ◐ (image target exists; not rebuilt
this cycle) · G11 hosted browser validation ✗ not authorized ·
G12 production activation ✗ not authorized.
**Verdict: NO-GO for production browser activation.** Fixture-gated
experimental use only.
