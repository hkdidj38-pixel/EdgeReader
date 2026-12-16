# Exact commands (cycle 3) — base 035c167029ca7b68c720f5fa8cd02e8cae9a4000

Host: Linux microVM x86_64, 2 cores, 8 GiB. Node v24.22.1. Rust 1.96.0
(rustup scratch). Builds in /tmp/kilo2/ox-scratch copies, --locked.
Production tree untouched (git status clean at start/end).

## Setup
- apt-get install gcc g++ make pkg-config libfontconfig1-dev libclang-dev clang python3 git ca-certificates perl cmake ninja-build → 0
- rustup 1.96.0 minimal (RUSTUP_HOME=/tmp/kilo2/rustup) → 0
- npm ci (root) → 0; npm ci --prefix apify → 0

## Builds (seeded target dirs from cycle-3 LTO base; full base build 13m48s)
- A: cargo build --release --locked (browser-lto-base = cycle2 profile) → 35,220,168 B
- B: + dom-budget patch → 35,225,704 B (incremental 2m41s)
- C: + session-defer patch → 35,220,424 B (2m47s)
- D: B + session-defer → 35,225,896 B (2m51s)

## Fixture validation (localhost only, idle machine)
- profile-timing.mjs (PR30 harness) n=10/scenario × A/B/C/D → results/profile-*-n10.json
- browser-benchmark.mjs 100 attempts × A/B/D → results/bench-*.json
  (outcomes 70 ok / 10 RL / 10 NAV / 10 TIMEOUT in every variant)
- session-marks.mjs (sessionprof binary) n=25 → results/session-marks-n25.json
  create_context p50 16.0-16.6ms of Session::new 16.9-17.2ms

## Rust tests
- B: cargo test --release --locked → 13 passed (11 stock + 2 DOM-budget e2e)
- D: cargo test --release --locked → 13 passed
- C: cargo test --release --locked → 11 passed
- render crate (offline, standalone manifest): 8 unit (5 new dom_budget) + 11 integration passed
  (standalone lock generated in scratch then removed; bridge lockfile unchanged)

## TypeScript
- Production tree: lint ✓ typecheck ✓ test 328/328 ✓ test:security 89/89 ✓
  build ✓ typecheck:node ✓ typecheck:transport ✓ test:node/transport/policy ✓
  check-static-release ✓ apify typecheck ✓
- Production apify suite with D binary: 92/92
- G5 scratch (repo-g5): apify suite with D binary 93/93 (incl. new G5 test);
  root typecheck ✓ (after DestinationPolicyFn arity fix: policy(url, 0, "page"))

## Patch verification (clean clone at 035c167)
- git apply cycle2 lto-strip-profile.patch → OK
- git apply --check dom-budget / session-defer / combined / g5-robots-recheck → all OK

## G10 validation commands (authorized docker host; NOT run here — no docker)
  docker build --target runtime -f apify/Dockerfile -t edgereader-hybrid:cycle3 .
  docker images edgereader-hybrid:cycle3 --format '{{.Size}}'
  docker run --rm --memory=256m edgereader-hybrid:cycle3   # static default must refuse hybrid/binary absent
  # then fixture-smoke EDGEREADER_BROWSER_ENABLED=1 fixture allowlist only; record /proc peak + time + docker stats

## Not run
quickstart (never) · docker builds (unavailable) · hosted anything.
Browser traffic: loopback fixtures only.
