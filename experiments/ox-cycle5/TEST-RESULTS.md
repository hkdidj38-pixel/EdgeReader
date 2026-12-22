# Test results (cycle 5, base 035c167)

Rust F candidate (--locked, 1.96.0):
- bridge: 18/18 — 11 stock + 2 cycle-3 DOM e2e + policy truth table +
  proxy cap + robots vectors match (24 TS-generated cases) +
  robots snapshot gate + robots counting-server JS-fetch block e2e
- render crate: unchanged from cycle-4 (10 unit + 11 integration green then)

TypeScript production tree (unchanged):
- lint ✓ typecheck ✓ 328/328 · security 89/89 · build ✓
  static-release ✓
- apify 92/92 with F binary

TS candidate (scratch repo-g5):
- apify 95/95 with F binary
  (+G5 re-check, +concurrency cap=1, +RSS hog-kill, +snapshot builder)
- root suite in candidate tree: 328/328 + security 89/89 + lint ✓
  (robots.ts fetchRobotsGroups refactor proven behavior-preserving)

Adversarial (final F, direct spawn): heap-repeat ok · heap-loop
TIMEOUT-linger 576MiB (adapter path: structured RESOURCE_LIMIT_EXCEEDED
at 7.9s via RSS monitor, follow-up attempt ok) · churn RESOURCE_LIMIT/
TIMEOUT borderline at deadline · deep-nest RL · iframe-storm ok ·
big-markup RL 60ms/36MiB · attr-bomb RL. Orphans: 0.

CI (applied stack, research/ox-cycle5-container): Verify SUCCESS runs
49109897587, 49110410215 (Actor container: 256MiB peak 67.6MiB oom0;
static exclusion ✓). Final no-limit run 49111432983 in flight at
packaging time.
Skipped-as-passed: none.
