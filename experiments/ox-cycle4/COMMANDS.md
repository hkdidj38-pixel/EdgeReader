# Exact commands (cycle 4) — base 035c167029ca7b68c720f5fa8cd02e8cae9a4000

Environment persisted from cycle 3 (Rust 1.96.0 scratch, deps installed).

## Builds (incremental from cycle-3 D copy, seeded targets)
- E1: cargo build --release --locked (browser-hardened = D + request-policy
  hook + proxy cap + saturating counters) → ok
- E2: + redirect-error fix, remove_node guard, pre-parse estimate → ok
- E3: + Frame/Page budget threading → ok
- E-final: + trait headers param (v2) → ok, 35,241,128 B
  sha256 73545b66ad3a4e7554afcce0bf9d3d786d4f66dbc13e79db1539c7d1532ce234

## Fixtures / benches (localhost, idle machine)
- adversarial.mjs × D, E1, E2, E3 → results/adversarial-*.json
  (heap-repeat/heap-loop/churn/deep-nest/iframe-storm/big-markup/attr-bomb)
- browser-benchmark.mjs 100 attempts × D(rerun), E1, E2, E-final
  outcomes: D/E2/E-final 70/10/10/10; E1 80/10/0/10 (redirect-stop defect,
  fixed in E2 by attempt.error) — all retained in benchmarks/
- profile-timing.mjs n=10 × E

## Rust tests
- E bridge: cargo test --release --locked → 15 passed
  (incl. request_policy_truth_table, proxy_request_cap_denies_beyond_limit)
- render (offline standalone): 10 unit (7 dom_budget incl. pre-parse
  estimate + remove-unknown tests) + 11 integration passed; generated
  standalone Cargo.lock removed after.

## TypeScript
- Production: lint/typecheck/test 328, security 89, build, node lanes,
  check-static-release ✓; apify suite with E binary 92/92
- Scratch TS candidate (repo-g5 = G5 + adapter concurrency cap):
  apify 94/94 with E-final binary; root+apify typecheck ✓

## Patch verification (clean clone @035c167)
- cycle2 profile → cycle3 combined → hardened-delta → OK (sequential)
- cycle2 profile → combined-hardened (single patch) → OK
- ts-g5-concurrency.patch --check on top → OK

## G10 (not executed — no docker/podman/buildah in sandbox)
Template: files/experimental-hybrid-container.yml (workflow_dispatch only).
Commands it runs: docker build --target runtime; docker images size;
static-image binary-exclusion assert; --memory=256m loopback fixture smoke.

## Not run
quickstart · docker · hosted execution. Browser traffic: loopback only.
