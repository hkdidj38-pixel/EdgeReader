# Exact commands run (cycle 2) — base 035c167029ca7b68c720f5fa8cd02e8cae9a4000

Host: Linux 6.18.66 microVM x86_64, 2 cores, 8 GiB. Node v24.22.1, npm 11.19.1.
Rust 1.96.0 (rustup, scratch RUSTUP_HOME=/tmp/kilo2/rustup). All Rust builds in
/tmp/kilo2/ox-scratch/* copies with `--locked`; production tree untouched
(`git status` clean before and after).

## Toolchain (scratch only)
- apt-get install gcc g++ make pkg-config libfontconfig1-dev libclang-dev clang python3 git ca-certificates perl cmake ninja-build  → exit 0
- rustup-init -y --profile minimal --default-toolchain 1.96.0 (RUSTUP_HOME/CARGO_HOME under /tmp/kilo2) → exit 0

## Builds
- baseline: `cargo build --release --locked` (browser-baseline copy) → 14m19s, 59,782,040 B, exit 0
- stripped: `strip` on a copy of baseline → 47,739,248 B
- lto: `cargo build --release --locked` (browser-lto copy, profile patch applied) → 12m27s, 35,216,072 B, exit 0
- instrumented: `cargo build --release --locked` (browser-instrumented copy) → exit 0

## Benchmarks (PR30 harness, unchanged; EDGEREADER_BROWSER_BINARY per variant)
- `node browser-benchmark.mjs` (100 attempts) ×3 → bench-{baseline,stripped,lto}.json, all exit 0,
  outcomes 70 ok / 10 RESOURCE_LIMIT_EXCEEDED / 10 NAVIGATION_FAILED / 10 TIMEOUT each.
- `node ox-profile-split.mjs 25` (instrumented binary) → profile-instrumented-n25.json, exit 0.

## Rust tests
- `cargo test --release --locked` baseline → 11 passed
- `cargo test --release --locked` lto → 11 passed
  (scratch copies need docs/security/ip-classification-vectors.json at repo-relative depth)

## TypeScript (production tree, read-only verification)
- `npm ci` (root) exit 0; `npm ci --prefix apify` exit 0
- `npm run lint` exit 0 (13 infos) · `npm run typecheck` exit 0
- `npm test` → 328 passed (30 files)
- `npm run test:security` → 89 passed (8 files)
- `npm run typecheck:node`, `npm run typecheck:transport`, `npm --prefix apify run typecheck` → exit 0
- `npm run build` → ok · `npm run test:node|test:transport|test:policy` → ok
- `node scripts/check-static-release.mjs` → "static release check: ok"
- `npm --prefix apify test` (no binary) → 79 passed, 13 skipped (bridge-gated; not counted as passed)
- `EDGEREADER_BROWSER_BINARY=<baseline> vitest run browser-adapter+browser-security+hybrid-router` → 31/31
- `EDGEREADER_BROWSER_BINARY=<lto> npm test` (apify) → 92/92
- `EDGEREADER_BROWSER_BINARY=<stripped>` browser suites → 31/31

Not run: docker container builds (no docker in environment) — G10 stays ◐.
Never run: quickstart. No network browser traffic (loopback fixtures only).
