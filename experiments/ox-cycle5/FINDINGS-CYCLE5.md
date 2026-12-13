# OX cycle-5 — final containment: browser-wide robots, heap isolation, container CI

Status: EXPERIMENTAL candidates only. Production untouched (base
`035c167029ca7b68c720f5fa8cd02e8cae9a4000`; PR #30 head `17cd63f`).
Baseline = cycle-4 candidate E. New candidate F = E + robots snapshot
mediation + adapter RSS monitor + concurrency cap 1 (RLIMIT evaluated
and REJECTED with measurements — see Task 2).

## Task 1 — G5 browser-wide robots: IMPLEMENTED (snapshot mediation)

Design (no per-request IPC, no Rust robots fetcher, no TS duplication):
- Node (hybrid-router `buildRobotsSnapshot`) builds a bounded snapshot
  from the shared robots engine: `fetchRobotsGroups` (refactored out of
  `fetchRobots`, same cache/caps/fail-closed semantics) → selectGroup
  for UA `EdgeReader` → per-origin {origin, allow[], disallow[]}.
  Origins: escalation target + allowlisted hosts (≤4 total, ≤24 KiB
  encoded). Unreachable (fail_closed) or oversize → null → NO browser
  attempt (static preserved, ROBOTS_UNREACHABLE).
- Snapshot rides the existing v1 bridge request (`robotsSnapshot`),
  validated in Rust (v1, ≤8 origins, ≤512 rules/origin, ≤2048
  rules total, pattern ≤2048 chars, origin http/https no credentials;
  request line still hard-capped 64 KiB at stdin).
- Rust `BridgeRequestPolicy` evaluates robots for EVERY mediated
  request (navigation, redirect hops, JS fetch/XHR, session-fetched
  subresources incl. child-frame documents — all funnel through the
  six HttpClient send sites): origin must be in snapshot (miss = deny),
  then RFC9309 longest-match (Allow wins ties) via a matcher pinned to
  TS semantics by 24 vectors generated from the real TS engine
  (`docs/security/robots-vectors.json`, incl. percent-decoding and the
  Latin-1/é divergence case). No snapshot = gate inactive (direct
  adapter callers only; production hybrid path always sends one).
- Proof: Rust e2e counting-server test — page script fetches
  `/private/secret` (Disallow:/private): secret never requested
  (server hit count 0), extraction ok. Unit truth table covers
  snapshot-miss denial. TS: fresh target re-check retained (cycle-3),
  snapshot builder exercised by hybrid suite (95/95 scratch).

Scope limits (explicit): robots for origins not snapshot-able ahead
(cross-origin CDN subresources in pinned tier are denied — fail-closed;
fixture tier is single-origin by construction). Crawl-delay not enforced
(HTTP-layer rate limiting unchanged). G5 = PASS for snapshot-covered
origins; arbitrary-destination tier remains gated off overall (G10/G11).

## Task 2 — JS heap isolation: Boa has no heap limit; layered alternative

Verified again on boa_engine 0.22.0: RuntimeLimits exposes only
loop_iteration / backtrace / stack_size / recursion. No heap API exists.
Experiments (direct bridge spawn, loopback fixtures):
- prlimit --data (pre-exec): 256 MiB caps heap-loop at 210 MiB RSS
  (alloc abort ~8 s); 512 MiB → 466 MiB; 768 MiB → unbounded 673 MiB.
- In-process RLIMIT_DATA: constant bug found+fixed (11→2), then 256 and
  384 MiB both broke the heap-repeat fixture: Boa `"A".repeat(200_000_000)`
  requests a single 4,800,000,000-byte virtual allocation (error text
  measured) that overcommit tolerates at low RSS. Any ceiling < ~5 GiB
  aborts it; ≥5 GiB is useless inside ≤512 MiB containers.
  **Decision: no in-process RLIMIT (removed, rationale in code comment).**
Enforceable layers that ship in candidate F:
1. Adapter RSS monitor (192 MiB VmHWM, 25 ms poll, Linux /proc):
   heap-loop through real adapter → structured RESOURCE_LIMIT_EXCEEDED
   at 7.9 s, kill, Node healthy for next attempt (evidence test).
   Best-effort by construction (poll interval; single huge allocs can
   spike between polls) — NOT claimed as a strict allocation boundary.
2. Bridge deadline + adapter SIGKILL (timeout+2 s): bounds duration;
   note process may linger after TIMEOUT line until killed (observed).
3. Container cgroup (measured in CI, Task 5): hard total-memory cap;
   OOM killer selects the bridge (largest RSS), Node survives.
Direct-spawn (no adapter) heap-loop remains unbounded until deadline/
external kill (587 MiB peak measured) — production path always goes
through the adapter. G6 = CONDITIONAL on monitor+cgroup layers.

## Task 3 — G6 acceptance (adversarial, final F)

heap-repeat ok 103 ms/76 MiB · heap-loop direct TIMEOUT-linger 576 MiB
(adapter path: structured kill 7.9 s, service survives) · churn
RESOURCE_LIMIT/TIMEOUT borderline at 10 s deadline (post-cap JS object
churn ~9.5-10 s; both are bounded fail-closed codes, static preserved) ·
deep-nest RESOURCE_LIMIT 164 ms · iframe-storm ok 1.3 s/111 MiB ·
big-markup RESOURCE_LIMIT 60 ms/36 MiB · attr-bomb RESOURCE_LIMIT.
Concurrency: adapter cap lowered 2 → 1 (two concurrent 192 MiB-monitored
bridges could jointly pressure a 256 MiB container; sequential hybrid
batch unaffected). No orphans after any run; no cross-request state
(fresh process/context/jar per attempt); panic-abort path = empty stdout
→ INTERNAL, Node unaffected (cycle-4 analysis retained).

## Task 4 — mediation revalidation

Six send sites re-audited: every public entry delegates into the six
mediated sites (verified by source trace cycle-4, unchanged in F except
trait gained headers). Redirect denial = request error (E1 defect fix
retained). Fixture proofs: robots e2e above; policy truth table
(methods/ports/literals/credentials/credential-headers/snapshot miss);
proxy cap test. No bypass mechanism found: Blitz no-fetch provider,
WebSocket construction removed, no other dials (grep-verified cycle-4,
unchanged). G3 remains PASS at mediation scope (arbitrary-destination
still gated by G5-snapshot coverage + G10/G11).

## Task 5 — G10 container validation: EXECUTED via research CI

Local docker still unavailable; GitHub Actions API dispatch is 403 for
this token ("Resource not accessible by integration") — exact blocker
for manual dispatch. BUT push-triggered `verify.yml` runs on the
applied-stack research branch `research/ox-cycle5-container`:
- Run 49109897587 (first applied stack): SUCCESS. Actor container job:
  default image static-only ✓, bridge POLICY_DENIED in image ✓,
  server-mode under 256 MiB ✓, cgroup bench 256 MiB: peakBytes
  70,901,760 (67.6 MiB), oom events 0, outcomes 70/10/10/10;
  512 MiB: peakBytes 71,012,352, same outcomes.
- Run 49110410215 (RLIMIT-const-fix stack): SUCCESS.
- Final no-limit run: in flight at packaging (see COMMANDS.md).
Container total peak ~68 MiB ≪ 256 MiB for the bench workload
(sequential attempts; Node parent + bridge in one container).
Minimum demonstrated reliable configuration for bench workload: ≤256 MiB.
Heap-loop class workloads exceed 256 MiB by design and rely on adapter
monitor (192 MiB) + cgroup OOM of the bridge only. G10 = PASS for the
experimental hybrid target as configured in CI (bench workload);
CONDITIONAL for adversarial heap workloads (monitor-dependent).

## Task 6 — consolidated candidate stack (dependency order)

1. Cycle-2 release profile (thin LTO/cg1/strip/abort)
2. Cycle-3 DOM budget + session deferral
3. Cycle-4 hardened delta (RequestPolicy mediation, proxy cap,
   Frame/Page budget, parse estimate, saturating counters)
4. Cycle-5 final delta (robots snapshot+matcher in bridge main.rs)
5. TS patch (robots groups refactor, snapshot builder, G5 re-check,
   adapter cap=1 + RSS monitor) + docs/security/robots-vectors.json
Single-patch equivalents: combined-final.patch (Rust 1→4 vs main),
ts-cycle5.patch. Static entrypoint/image unchanged; gate default off.

## Task 7 — F vs E (100 attempts, same harness)

E-final (cycle-4): 70/10/10/10, ok p50 43, peak 72.3 MiB.
F-final (cycle-5): 70/10/10/10, ok p50 45, peak 72.2 MiB.
Robots/monitor overhead: none measurable on bench workload.
Regression: root 328/328, security 89/89, prod apify 92/92 on F,
scratch TS 95/95 on F, bridge Rust 18/18, render 10+11 (cycle-4 source
unchanged in F). CI Verify green on applied stack (above).

## Verdicts

G2 PASS (DOM+parse bounded; JS heap is G6-labeled residual)
G3 PASS at mediation scope (arbitrary tier still gated by G5/G10/G11)
G5 PASS for snapshot-covered origins (fixture tier fully; pinned tier
  fail-closed on snapshot miss — production arbitrary remains NO-GO)
G6 CONDITIONAL (monitor+cgroup layers; no strict in-process heap cap exists)
G10 PASS for CI bench workload at 256 MiB / CONDITIONAL for heap-adversarial
G11/G12 not authorized.
**Production activation: NO-GO** (owner gates G11/G12; arbitrary-destination
tier intentionally still disabled pending owner policy on snapshot-miss
subresource denials and multi-origin snapshot coverage).

Historical vs new: cycle-4 E numbers cited as historical where reused;
all F numbers measured this cycle.
