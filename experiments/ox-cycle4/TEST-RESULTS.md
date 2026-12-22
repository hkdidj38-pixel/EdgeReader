# Test results (cycle 4, base 035c167)

Rust (E candidate, --locked):
- bridge: 15/15 — 11 stock + 2 cycle-3 DOM-budget e2e +
  request_policy_truth_table (methods/ports/literals/credentials/
  credential-headers/fixture tier) + proxy_request_cap_denies_beyond_limit
- oxibrowser-render: 10 unit (7 dom_budget: parse counts, sentinel,
  text/attr latch, depth latch, pre-parse estimate, remove-unknown-guard,
  unlimited default) + 11 integration passed

TypeScript production tree (unchanged):
- root lint ✓ typecheck ✓ 328/328 · security 89/89 · build ✓
  node/transport/policy lanes ✓ · check-static-release ✓
- apify: typecheck ✓ · 92/92 with E binary (real-bridge suites executed)

TS candidate (scratch repo-g5: G5 re-check + adapter concurrency cap):
- apify 94/94 with E-final binary (new: G5 robots re-check test,
  concurrency-cap fail-fast test)

Adversarial fixtures (loopback, bench/adversarial.mjs):
- heap-repeat ok · heap-loop TIMEOUT (harness SIGKILL at 25s; 587MiB peak;
  bridge TIMEOUT line written at deadline, process lingers — documented)
- churn RESOURCE_LIMIT_EXCEEDED (was INTERNAL pre-fix) · deep-nest
  RESOURCE_LIMIT · iframe-storm ok 111MiB · big-markup RESOURCE_LIMIT
  57ms/37MiB (was 2323ms/375MiB) · attr-bomb RESOURCE_LIMIT

Orphans: 0 bridge processes after all runs.
Skipped tests: none counted as passed.
