# Test results (cycle 3, base 035c167)

Rust (scratch, --locked, 1.96.0):
- A-equivalent stock bridge tests (via C): 11/11
- B (DOM budget): 13/13 — incl. dom_budget_stops_bigdom_construction (2k cap,
  RESOURCE_LIMIT_EXCEEDED <5s) and dom_budget_allows_hydrated_under_caps (ok)
- D (combined): 13/13
- oxibrowser-render: 8 unit (5 new: parse counts/exceeds, sentinel create,
  text+attr latch, depth chain latch, unlimited default) + 11 integration passed

TypeScript (production tree unchanged):
- root: lint ✓, typecheck ✓, 328/328, security 89/89, build ✓,
  node/transport/policy lanes ✓, static-release check ✓
- apify: typecheck ✓; 92/92 with D binary (real-bridge suites executed, not skipped)

G5 candidate (scratch repo): apify 93/93 with D binary (new test:
fresh robots re-check Disallow → fallbackError=ROBOTS_DISALLOWED, bridge
spawn counter unchanged, static preserved). Root+apify typecheck ✓.

Skips: none counted as passed. Bridge-gated suites always run here with
EDGEREADER_BROWSER_BINARY set to a freshly built binary.
Orphans: 0 edgereader-browser processes after all bench/test runs.
