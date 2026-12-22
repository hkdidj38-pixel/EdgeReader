# Exact commands (cycle 5) — base 035c167029ca7b68c720f5fa8cd02e8cae9a4000

Sandbox was wiped; toolchain reinstalled (apt gcc/clang/etc + rustup 1.96.0).
E source reconstructed by applying PR30 patches in order to pristine copy
(cycle2 lto → cycle3 combined → cycle4 hardened-delta), then F edits.

## Builds
- E recon: cargo build --release --locked (15m07s) → bench reference
- F: + final-delta (robots snapshot/matcher, RLIMIT experiments concluded
  in removal) → incremental builds; final binary 35,258,536 B
  sha256 490572fbcfb455c0f5ab05f84fb9b78d9b6f56bc67613438be75bbbbbed33096
  (note: bench5/bin/F-final rebuilt after mut-fix; hash recorded at packaging)
- RLIMIT experiments: prlimit --data={192,256,384,512,768}MiB × hydrated/
  bigdom/heap-loop (python harness /tmp/kilo2/rlimit-exp.py, loopback)

## Tests
- F bridge: cargo test --release --locked → 18 passed
  (incl. robots_matcher_matches_ts_vectors, robots_snapshot_gate_*,
  robots_snapshot_blocks_js_fetch_to_disallowed_path counting-server e2e)
- TS vectors generated from real engine via throwaway vitest
  (isPathAllowed → docs/security/robots-vectors.json, 24 cases)
- repo-g5 (TS candidate): apify typecheck ✓ root typecheck ✓;
  adapter+hybrid files 21 passed (cap=1, RSS hog-kill test);
  full apify suite with F binary 95/95
- heap-adapter evidence (throwaway vitest, deleted after capture):
  heap-loop via real adapter → RESOURCE_LIMIT_EXCEEDED 7.9s, follow-up ok
- Production: npm ci ×2, lint ✓ typecheck ✓ test 328/328 ✓
  test:security 89/89 ✓ build ✓ check-static-release ✓
  apify prod suite with F binary 92/92

## Benches / adversarial (loopback, idle machine)
- adversarial.mjs × D(c4 hist.), E1/E2/E3(c4), F(256/384/512/no-limit)
  → results/adversarial-*.json (retained in handoff)
- browser-benchmark.mjs 100 attempts: E-final(c4 hist.), F 70/10/10/10
  ok p50 45 peak 72.2MiB (results/bench-F-final.json)
- profile-timing n=10: E (cycle4)

## Container CI (G10)
- gh api actions/permissions → 403 "Resource not accessible by integration"
  (manual dispatch BLOCKED for this token; recorded exact blocker)
- Pushed applied-stack branch research/ox-cycle5-container (3 commits:
  stack, RLIMIT const fix, RLIMIT removal). Push-triggered Verify runs:
  49109897587 SUCCESS (17m19s) incl. Actor container build:
    256MiB cgroup peakBytes 70901760 oom0 outcomes 70/10/10/10;
    512MiB peakBytes 71012352. Evidence: results/ci-container-evidence.json
  49110410215 SUCCESS. Final no-limit run 49111432983 in flight at packaging.

## Not run
quickstart · hosted Apify · local docker (unavailable).
