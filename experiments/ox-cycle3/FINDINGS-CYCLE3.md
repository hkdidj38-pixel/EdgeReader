# OX cycle-3 — bounded DOM construction, session deferral, G3/G5/G10 audits

Status: EXPERIMENTAL candidates only. Production untouched (`git status`
clean; verified base `035c167029ca7b68c720f5fa8cd02e8cae9a4000`, main and
PR #30 head `18c530a` re-verified remotely at cycle start).
Continues PR #30 cycle-2 (LTO profile candidate preserved as-is; not
re-measured except as A-baseline below).

## Task 1 — panic=abort implications (from cycle-2 patch, retained)

- Bridge writes its single stdout line only at process end. A panic with
  `panic="abort"` therefore yields no partial output: adapter sees empty
  stdout → `INTERNAL` (`browser-adapter.ts` parse-fail path). Same
  observable outcome as unwind-to-main (no catch_unwind at bridge top
  level), minus diagnostics: panic message goes to stderr, which the
  adapter drains/discards by design.
- JS-thread panics are NOT caught by the eval `catch_unwind` guards under
  abort (process dies first). blast radius unchanged: one-shot subprocess,
  SIGKILL deadline in adapter, no child processes spawned by the bridge
  (threads only) → no orphan risk added; zero orphans observed in all
  cycle-3 bench runs (`ps` check = 0).
- Verdict: acceptable for the one-shot bridge; if the owner ever wants
  structured panic outcomes, drop `panic="abort"` (one line) and
  re-measure size. Not done here (cycle-2 numbers stand).

## Task 2 — core-side DOM construction budget (candidate B/D)

Earliest enforceable boundary found: `RenderDocument` mutation methods in
vendored `oxibrowser-render` (`create_element`, `create_text_node`,
`append_child`, `insert_before`, `set_attribute`). Verified: every live-DOM
growth path in core passes through them — JS hooks in `runtime.rs`
(render-doc append/insert/textContent/createTextNode), innerHTML graft
(`recreate_subtree_from_snapshot`), shadow-DOM fragment append. No
`document_mut()` callers exist in core. Initial HTML parse is Blitz-internal
(uninterceptable); it is counted post-parse in `from_html_with_budget`
BEFORE style/layout resolve (over-budget parse skips resolve entirely).

Patch (`patches/dom-budget.patch`, vs cycle-2-profiled tree):
- `DomBudget {max_nodes, max_text_bytes, max_attr_bytes, max_depth}`
  (0 = unlimited = upstream default), counters latched in RenderDocument.
- Cumulative created-node count, text bytes (parse + create_text_node;
  textContent setter routes through it), attr name+value bytes
  (set_attribute), depth (ancestor walk + early-exit subtree-height walk
  on append/insert).
- On breach: `budget_exceeded` latches; creation returns sentinel id
  `u32::MAX`, mutations no-op — the post-cap JS loop runs cheap and the
  bridge surfaces `RESOURCE_LIMIT_EXCEEDED` via existing
  `CoreError::JsRuntimeLimit` mapping (gates added in
  `Session::reconcile_native_mutations` + `Session::dom_snapshot` so no
  partial DOM is ever served). No success-with-partial-content path.
- Config threaded exactly like the S5.2 websocket patch:
  BrowserConfig → JsRuntimeConfig → js_thread_loop → document builds
  (main + child frames). Bridge derives budgets from the existing v1
  request (nodes/depth direct; text/attr = serialized cap). No protocol
  change. Flag-synced to async side each JS-loop iteration via the same
  `Arc<AtomicBool>` pattern as `dom_dirty`.
- Also: explicit `NoFetchNetProvider` replaces reliance on Blitz's
  implicit dummy provider (see G3).
- Residuals (documented): throwaway fragment parses for innerHTML are
  input-bounded (string already in memory) but use unlimited budget until
  grafting, where live-doc counters then apply; cumulative (not live)
  counting means create/remove churn can latch the budget — conservative,
  fail-closed, correct for one-shot extraction.

Measured (profile n=10, bigdom fixture): 2,442 ms / 191 MiB → **1,493 ms /
73 MiB** (−39% time, −62% peak). 100-attempt bench peak 190.7 → 72.8 MiB.

Tests: render crate 5 new unit tests (parse count, sentinel, text/attr
latch, depth chain, unlimited default) + bridge e2e tests (bigdom 2k-cap
fast RESOURCE_LIMIT; hydrated under caps ok). All green (see TESTS).

## Task 3 — session initialization (candidate C/D)

Instrumented split (n=25, `results/session-marks-n25.json`):
Session::new p50 17.2 ms = `create_context` 16.6 ms (spawning/channels
≈0.6 ms). Inside create_context: builder+console+fetch/XHR+storage+URL+
events ≈0.8 ms; the `register_window_globals` segment dominates
(HISTORY_LOCATION_BOOTSTRAP eval alone ≈3.3 ms of its 3.9 ms-to-observer
mark; observer eval + ~400 property registrations + post-wg registrations
make up the rest of the ~15 ms window→wasm segment).

Root cause: `register_window_globals` runs at context creation with an
EMPTY page URL (main-frame `create_context` passes `""`), then AGAIN at
SetPageUrl — and Session::navigate always calls SetPageUrl BEFORE
SetDocument/scripts (session.rs:2082). The create-time call is redundant
for the navigation flow.

Candidate (`patches/session-defer.patch`): `defer_window_globals`
(BrowserConfig→JsRuntimeConfig→create_context, default off). When on and
page_url is empty (main-frame creation + recreation paths), initial
registration is skipped; SetPageUrl/SetUserAgent re-register with the
real URL before scripts run. Child frames pass a real base_url and always
register. Contract: enabling side must SetPageUrl before evaluating
scripts on a fresh main context (bridge always navigates first).
Behavior when flag off: byte-identical upstream path.

Measured: hydrated profile p50 53 → 45 ms (C alone); hang 78 → 73 ms.
No correctness regression: TS browser suites + apify 92/92 on D binary.
No process reuse, no cross-request state (registration still per-context).

## Task 4 — G3 browser-native policy (audit; BLOCKED for arbitrary destinations)

Egress inventory (code-verified this cycle):
1. Navigation + Session-layer subresources + JS fetch/XHR: all via the
   single wreq `HttpClient` (`Proxy::all(bridge proxy)`), redirect hops
   re-enter proxy+custom SSRF policy per hop. Destination/IP/port pinned
   at proxy (existing bridge). **Destination containment: PASS.**
2. Blitz-internal subresources (img/css during parse/layout): default
   `DummyNetProvider` = no fetch; candidate makes it an explicit
   `NoFetchNetProvider` in the vendored render crate. No egress. PASS.
3. WebSocket: `connect_async` direct-dial exists in `network/ws.rs` but
   constructor+bridge thread are removed by vendored S5.2 patch
   (bridge always sets disable_websocket). Denied by construction. PASS.
4. No other TcpStream/Udp dials in core (grep clean); DNS precheck emits
   resolver queries for page-controlled hostnames (metadata only, no HTTP).
5. `maybe_intercept` (session.rs:398) is a real per-request hook for
   fetch-channel requests ONLY (pause/resume registry; bridge registers
   no patterns → Proceed fast path). Even wired, it cannot see navigation
   fetches, wreq-internal redirect hops, or CONNECT-interior requests.

Residual (unchanged, fundamental): inside CONNECT tunnels the inner
request (method/path/headers/cookies) is invisible without TLS
interception (explicitly rejected) or a wreq fork-level middleware/
connector (not minimal, not auditable at this scope). **G3: BLOCKED for
arbitrary destinations; CONDITIONAL PASS for fixture/allowlist tier**
(all mechanisms above contained at destination level). Production stays
gate-off/fixture-only. No code change proposed for the CONNECT interior.

## Task 5 — G5 browser robots (candidate, TS)

Design implemented in scratch (`patches/g5-robots-recheck.patch`):
- `createDestinationPolicy` gains `bypassRobotsCache` (fresh bounded
  robots fetch, same caps/fail-closed semantics as static path).
- hybrid-router re-checks the exact escalation target with that policy
  immediately before any browser attempt; denial/unreachable →
  `fallbackError=ROBOTS_*`, static result preserved, zero spawns.
- Scope (explicit): navigation target only. In-browser redirects and
  subresource/frame requests are NOT robots-checked — same observability
  boundary as G3; destination-contained by proxy, fixture-gated.
  Browser fallback can no longer bypass a robots denial that a fresh
  static-policy evaluation would return for the target URL.
Test: counting-robots transport (Allow → Disallow) proves fresh re-check
blocks spawn (bridge counter unchanged). apify suite 93/93 with candidate.

## Task 6 — G10 container: BLOCKED (environment)

No docker/podman/buildah and no socket in this sandbox (`docker: command
not found`). Exact blocker recorded; reproducible validation commands for
an authorized docker host are in COMMANDS.md (`docker build --target
runtime`, size/inspect/`docker run --memory=256m` smoke). The Dockerfile
`runtime` stage needs no change for the LTO profile (cargo build picks
profile from Cargo.toml). Image size/cold-start/RSS under 256 MiB:
UNMEASURED. Sampled bridge peak (72 MiB on bigdom-capped D) is process
RSS, not container memory — must not be conflated. **G10: BLOCKED.**

## Task 7 — A/B/C/D validation (identical fixtures/host; raw JSON in benchmarks/)

Profile n=10 (hydrated/bigdom p50; peak MiBmax):
A 53 ms / 2442 ms·191 · B 51 / 1493·73 · C 45 / 2392·190 · D 42 / 1478·73.
100-attempt bench (outcomes identical 70/10/10/10 everywhere):
A ok p50 55 p95 82 peak 190.7 · B 53 / 83 / 72.8 · D 44 / 74 / 72.4.
Expected denials (RESOURCE_LIMIT bigdom, NAVIGATION_FAILED redirect,
TIMEOUT no-response) labeled as such in raw rows; zero unexpected failures;
zero orphan processes observed. D (combined) strictly dominates: session
deferral is orthogonal to DOM budgeting and their gains compose.

## Task 8 — regression (exact commands in COMMANDS.md)

Root 328/328 · security 89/89 · lint/typecheck/build/node lanes/static
check ✓. Apify typecheck ✓; suite on D binary 92/92 (production tree),
93/93 (G5 scratch). Rust: A-profile baseline tests via B/C/D runs —
bridge tests A-equivalent 11/11 (C), B 13/13, D 13/13; render crate
5 new + 11 integration pass. Skipped-browser suites were executed with
real binaries, never counted from skips. Production `git status` clean.

## Gates

- G2 bounded DOM: **PASS** (candidate; construction + serialization)
- G3 network containment: **BLOCKED** arbitrary destinations /
  CONDITIONAL fixture tier (destination PASS, CONNECT-interior BLOCKED)
- G5 robots: **CONDITIONAL** (target re-check implemented; in-browser
  scope residual under G3)
- G6 isolation: **CONDITIONAL** (per-attempt process, 0 orphans observed;
  no in-process rlimit/CPU budget — cgroup backstop, container unverified)
- G10 container: **BLOCKED** (no docker in environment)
- G11/G12: not authorized.
**Production verdict: NO-GO (unchanged).** Candidates B/C/D + G5 are
experimental, measured, and ready for owner-gated application in
dependency order: cycle-2 profile → dom-budget → session-defer → G5.

Historical vs new: cycle-2 figures cited as historical; every A/B/C/D
number above was measured this cycle on the stated host (2-core microVM).
