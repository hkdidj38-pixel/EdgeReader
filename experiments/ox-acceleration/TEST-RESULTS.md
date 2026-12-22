# Test results (cycle 2, base 035c167)

TypeScript (production tree, verification only — no code changed):
- root lint: pass (13 infos) · root typecheck: pass
- root vitest: 328 passed / 30 files
- root security lane: 89 passed / 8 files
- typecheck:node, typecheck:transport, apify typecheck: pass
- root build: pass · node-document/transport/policy lanes: pass
- check-static-release.mjs: ok
- apify suite without binary: 79 passed, 13 skipped
  (bridge-gated via skipIf(!BRIDGE_PRESENT) — skipped ≠ passed)

With real bridge binaries (EDGEREADER_BROWSER_BINARY):
- baseline binary → browser-adapter + browser-security + hybrid-router: 31/31
- LTO binary → same suites 31/31; FULL apify suite 92/92 (8 files)
- stripped binary → browser suites 31/31

Rust (scratch copies, cargo 1.96.0, --locked):
- baseline: cargo test --release → 11 passed
- LTO variant: cargo test --release → 11 passed
  (classifier vector test requires repo-relative docs/security/ layout)

Skipped browser tests were re-run against built binaries above; none are
reported as passed on the basis of skipping.
