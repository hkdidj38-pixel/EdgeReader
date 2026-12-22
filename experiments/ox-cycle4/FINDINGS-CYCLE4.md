# OX cycle-4 — security convergence (G3 mediation, G2/G6 hardening, release-candidate stack)

Status: EXPERIMENTAL candidates only. Production untouched (verified base
`035c167029ca7b68c720f5fa8cd02e8cae9a4000`; PR #30 head was `b7cc223`).
Performance baseline = cycle-3 candidate D (not re-optimized this cycle).

## Task 1 — consolidation audit

Dependency order verified by clean-tree application (this cycle):
cycle-2 `lto-strip-profile.patch` → cycle-3 combined (DOM budget + session
defer) → cycle-4 `hardened-delta.patch` → TS patch (`ts-g5-concurrency.patch`).
`combined-hardened.patch` (cycle2→final in one patch) also applies clean.

Intentional behavior changes in the combined stack (all default-off or
bridge-gated; no silent upstream divergence):
- DOM budget: cumulative counters (churn latches by design), sentinel id
  past cap, pre-parse estimate may deny script-literal-heavy pages,
  insert_before with parentless anchor is now a no-op, resolve skipped
  on over-budget parse (gate errors before serving).
- Session deferral: flag contract (SetPageUrl before eval on fresh main
  context) — bridge navigation always satisfies it; upstream default off.
- Request policy (new): cookie provider detached under policy; POST and
  other non-GET/HEAD browser requests denied (form POST navigations fail
  closed — extraction bridge never submits forms); credential headers
  denied; redirect hops re-evaluated, denial errors the request.
- Adapter concurrency cap: fail-fast RESOURCE_LIMIT_EXCEEDED beyond 2
  concurrent spawns (sequential hybrid batch unaffected).
- Proxy: 256-connection cap per bridge process, excess 403 pre-dial.
Static production image/execution: untouched (no binary in runtime-static;
gate default off). Verified by check-static-release + full suites.

## Task 2 — G3 request-level mediation: IMPLEMENTED at HttpClient boundary

Question answered: YES — complete mediation of HTTP request *dispatch*
is possible at an OxiBrowser-owned boundary before wreq/TLS, without
forking wreq or TLS interception.

Coverage inventory (every send site in `network/client.rs`):
327 fetch_with_overrides (GET), 389 request_with_overrides (any method —
JS fetch/XHR and Session requests funnel here), 731 intercept (Continue),
885 post_with_overrides, 914 post_json, 943 post_form. All other public
entries delegate into these six (fetch_text/bytes/response→fetch_with_-
overrides; request_with_auth/context→request_with_overrides after
challenge/preflight handling inside the same client; challenge_retry→
fetch_with_overrides). Each site now calls `check_request_policy`
beside the existing SSRF check; the wreq redirect custom policy evaluates
every hop through the same hook (denial = attempt.error, never a served
3xx). Cookie injection inside wreq is eliminated under policy (provider
not attached). Blitz-internal subresources: explicit NoFetchNetProvider.
WebSocket: construction removed by S5.2 vendor patch.
Bridge policy (`BridgeRequestPolicy`): GET/HEAD only; http/https only;
no URL credentials; Cookie/Authorization/Proxy-Authorization headers
denied; pinned tier: literal blocked IPs denied + ports 80/443 only;
fixture tier: operator allowlist hosts only (any port). Destination
IP pinning/classification remains the enforcing proxy's independent job.

Not mediated (explicit residuals):
- Robots inside the browser (see G5) — hook has no robots data.
- wreq-internal details below the hook: TLS SNI/cert (verification ON,
  unchanged), HTTP/2 pseudo-headers, header capitalization/order.
- DNS lookups by SSRF precheck (metadata only, no HTTP).
- Non-HTTP mechanisms: none found (no UDP/WebSocket-after-patch/raw TCP).
Verdict G3: request-dispatch mediation PASS at hook scope; arbitrary-
destination execution remains BLOCKED overall (robots-in-browser + G10).

## Task 3 — G5 robots scope (final)

Enforced: (1) static fetch already robots-gates every hop; (2) TS fresh
cache-bypassed re-check of the exact escalation target before spawn
(cycle-3, retained); (3) Rust hook denies non-GET/HEAD, credentialled,
wrong-port and blocked-literal redirect hops.
Not enforced: robots for browser-internal redirects to *allowed* URLs,
JS-driven navigations, subresource/frame requests — unobservable without
per-request robots data in-process (would duplicate the TS robots engine
in Rust or add per-request IPC; both rejected this cycle). Fixture tier
contains destinations to operator allowlist; pinned tier stays NO-GO.
No recursive fetching: re-check is one bounded robots fetch (500 KiB cap,
cached semantics preserved, bypass only on read). G5 = CONDITIONAL.

## Task 4 — G2 robustness audit (adversarial fixtures, D vs E)

New hardened paths found and closed this cycle:
- Second unlimited document build in navigation (`Page::from_html` →
  Frame): budget now threaded through Frame/Page construction.
  Big-markup (30k-div static HTML): 2,323 ms/375 MiB → 57 ms/37 MiB.
- Pre-parse estimate in both budgeted RenderDocument constructors
  (opens×2 > max_nodes ⇒ skip Blitz parse entirely, stub doc latched).
- `remove_node(sentinel)` panic (churn showed INTERNAL crash): guarded;
  churn now RESOURCE_LIMIT_EXCEEDED (9.5 s — post-cap JS object churn
  still costs loop iterations; bounded by deadline, documented).
- Saturating counters everywhere (overflow infeasible anyway).
Verified closed: JS-created elements/text/attrs (cumulative — repeated
create/delete cannot bypass), deep nesting (ancestor+subtree height),
shadow-DOM graft (routes through counted methods), child documents
(per-doc budget; aggregate across many frames bounded by deadline —
iframe-storm 40 frames: ok, 111 MiB, 1.2 s, documented residual).
NOT bounded in-process: JavaScript heap. Boa 0.22 RuntimeLimits has no
heap API (loop/stack/recursion/backtrace only — registry-verified).
Heap-loop fixture (200k retained arrays): 587 MiB peak, bridge TIMEOUT
line at deadline but process lingers until external SIGKILL (observed
25 s harness kill; production adapter kills at timeout+2 s). Single-shot
allocations (200 MB repeat) peak-sampled 76 MiB and complete. Heap is
therefore container-cgroup/deadline bound — see G6. G2 (DOM): PASS with
heap residual carried to G6.

## Task 5 — G6 limits matrix (code vs container)

| Limit | Implemented in code | Depends on container |
|---|---|---|
| DOM nodes/text/attrs/depth | YES (construction budget) | — |
| Serialized/IPC output | YES (bridge caps + adapter stdout cap) | — |
| Response bytes (compressed) | YES (core caps + proxy tunnel caps) | — |
| Decoded bytes | YES (core max_response_body_bytes) | — |
| Network request count | YES (proxy 256/process; adapter concurrency 2) | — |
| Execution deadlines | YES (bridge tokio timeout; adapter SIGKILL +2 s) | — |
| Browser concurrency | YES (adapter cap; hybrid sequential) | — |
| Process-tree termination | single process, no children; SIGKILL verified | — |
| Crash recovery | subprocess → structured INTERNAL; Node unaffected | — |
| JS heap | NO (no Boa API) — loop-iteration cap only | YES cgroup OOM |
| Total process RSS | indirect (DOM+response budgets) | YES cgroup |
| CPU seconds | deadline only | YES cgroup cpu.max |

Adversarial evidence: raw rows in benchmarks/adversarial-*.json.
Panic-abort/forced-termination: zero orphan processes after every run
cycle (ps-verified); no shared state exists across attempts (fresh
process + fresh jar/context per attempt).

## Task 6 — G10 container: BLOCKED (unchanged environment fact)

No docker/podman/buildah in sandbox (rechecked). Reproducible CI
validation prepared as unexecuted template:
`patches/experimental-hybrid-container.yml` (in handoff `files/`):
builds `--target runtime`, asserts static image excludes the binary,
smokes the bridge under `--memory=256m` against loopback fixture.
256 MiB viability: process peaks measured locally (bigdom-capped 73 MiB,
iframe-storm 111 MiB, heap-loop 587 MiB unbounded) imply 256 MiB is
plausible for DOM-bounded workloads but heap-loop would OOM — minimum
reliable config cannot be claimed without container measurement. BLOCKED.

## Task 7 — D vs E acceptance (100 attempts, identical fixtures)

D (cycle-4 rerun): 70/10/10/10, ok p50 43 ms, peak 72.5 MiB.
E-final:        70/10/10/10, ok p50 43 ms, peak 72.3 MiB.
Security mediation overhead: none measurable. Expected denials
(RESOURCE_LIMIT bigdom, NAVIGATION_FAILED redirect-away, TIMEOUT) are
labeled in raw rows; zero unexpected failures in E-final.

## Task 8 — hybrid release-candidate stack (integration plan)

Order (each step: build locked, cargo test, apify suite with binary,
100-attempt bench distribution check; abort on any mismatch):
1. `build/ox-release-profile` — cycle-2 profile patch only.
2. `build/ox-dom-budget` — dom-budget.patch (+VENDOR-PATCH.md update).
3. `feat/ox-session-defer` — session-defer.patch.
   (Steps 2–3 may ship as combined-dombudget-sessiondefer.patch.)
4. `feat/ox-request-policy` — hardened-delta.patch (G3 hook, proxy cap,
   saturating counters, Frame/Page budget, parse estimate).
5. `feat/ox-browser-robots` — ts-g5-concurrency.patch (G5 re-check +
   adapter concurrency cap).
Never merge automatically; production gate stays OFF and pinned/
arbitrary tiers stay disabled until owner closes G3-residual/G10/G11/G12.
Rollback: revert per-step commit; flags default-off (budgets 0/unlimited,
defer false, policy None, TS cap/re-check are additive guards); final
fallback = remove vendor [patch] section + bridge config fields (see
VENDOR-PATCH.md rollback), restoring pristine upstream + static image.

## Regression (this cycle, exact commands in evidence/COMMANDS.md)

Root 328/328 + security 89/89 + lanes/static ✓. Apify prod 92/92 on E;
scratch TS-candidate 94/94 on E. Rust E: bridge 15/15 (incl. policy
truth table + proxy cap + prior DOM tests), render 10 unit + 11
integration. No skipped-as-passed counting. Production git clean.

## Verdicts

A Optimized Rust runtime: PASS (experimental candidate stack)
B Bounded DOM execution: CONDITIONAL (DOM+parse bounded; JS heap residual)
C Controlled-fixture hybrid: CONDITIONAL (mediation verified; G5 in-browser
  robots + heap residuals, fixture tier only)
D Arbitrary-destination execution: BLOCKED (robots-in-browser residual,
  G10 unverified, header policy is name-based allowlist-deny only)
E Experimental hybrid container: BLOCKED (no docker; CI template ready)
F Production activation readiness: BLOCKED / NO-GO (G3-residual, G5
  residual, G6 heap-container dependence, G10, G11/G12 unauthorized)

Historical (cycle-3) vs new (cycle-4) distinguished in benchmarks/;
all E numbers above measured this cycle.
