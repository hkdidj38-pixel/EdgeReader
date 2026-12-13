# Node migration: work in progress

**Supersession (owner directive):** the December 10 Cloudflare + Apify
hybrid blueprint is superseded. The canonical candidate is PR #27 @
`aa5d863` — Node.js 24 + Apify + single-instance SQLite, static-only
production, OxiBrowser isolated experimental research only. Earlier
Cloudflare/D1/Wrangler research is preserved in this repository as
historical evidence, not as the active implementation blueprint. Do not
prepare dual-runtime patches against superseded documents (`AGENT.md`
remains untouched historical evidence).

This branch combines the security follow-up with the current main branch and is not ready to merge or publish.

Implemented so far: Node test harness using in-memory SQLite; removal of the old database adapter, runtime entry and migration files; Node server and static batch routing; startup invalidation of local authorization tokens; conservative server authentication; local SQLite and single-instance boundary documentation. The 300 root tests pass under Node. Server startup must use exactly one active instance and snapshot data is not guaranteed to survive replacement.

## Follow-up reconciliation (this branch)

- **Key-Value Store removed from the supported runtime.** The retained
  `DurableSnapshotStore` layer, its `server.ts` helpers
  (`resolveKvStoreIdentifier` / `createApifyKvPort` / `EDGE_READER_KV_STORE`)
  and their tests were deleted: production `main.ts` never wired them in
  (it opens local SQLite via `openForServer`), and KV snapshot mirroring
  contradicted the single-instance, fail-closed token model. The server
  test now exercises the production wiring (local SQLite file reopened via
  `openForServer`). Snapshot row validation, owner/expiry checks and atomic
  single-use token consumption remain covered by `sqlite-store.test.ts`
  and the root security suites; no core-pipeline or security test was
  skipped or deleted to obtain a green result. Apify test count therefore
  drops by exactly the removed KV layer (13 durable-store tests + 1 KV
  identifier test).
- **Browser bridge retained as test-only coverage, excluded from
  production.** `apify/browser` (Rust), `browser-adapter.ts` and
  `hybrid-router.ts` remain so their security tests keep coverage, but:
  the Actor entrypoint imports neither module; batch input rejects any
  `mode` other than `static`; the esbuild production bundle contains no
  browser-gate code (enforced by `scripts/check-static-release.mjs`); and
  the default/last Dockerfile stage (`runtime-static`) ships no browser
  binary. The browser-capable `runtime` Docker target and CI cgroup
  benchmark steps are explicit non-default test targets only.
- **Cloudflare reference scan (case-insensitive:
  `cloudflare|wrangler|miniflare|D1Database|workerd`).** Active
  source/config (`src/`, `apify/src/`, `apify/.actor/`, `scripts/`,
  `.github/`, Docker/TS configs, README/BOUNDARIES/SECURITY/.env.example):
  **0 matches**. Remaining tracked matches are historical or vendored
  only: `AGENT.md` (11 lines, preserved old spec), historical records
  under `docs/` and `reports/` (incl. `docs/pure-apify-consolidation.md`,
  now banner-marked superseded), `docs/NODE-MIGRATION-FILES.md` (records
  `wrangler.toml` deletion), and vendored
  `apify/browser/vendor/oxibrowser-core/` (42 lines). Lockfiles: 0.
  Generated/dependency output (`node_modules/`, `apify/dist/`): matches
  are inside the `hono` dependency (its Cloudflare adapters and JSDoc
  examples retained in bundle comments); no first-party runtime code.
  Historical evidence was not rewritten.
- Root `engines` aligned to Node >=24. `AGENT.md` remains the preserved
  historical Cloudflare-era specification; where it conflicts with this
  migration, the migration instructions and `BOUNDARIES.md` govern.

## Verification snapshot (Node 24.22.1, this branch)

- `npm ci`, `npm --prefix apify ci`: pass.
- `npm run lint`, `npm run typecheck`, `npm run typecheck:node`,
  `npm run typecheck:transport`: pass.
- `npm test`: **328 passed** (30 files).
- `npm run test:security`: **89 passed** (8 files) — subset of the root
  total above; do not add them together.
- `npm --prefix apify run typecheck`: pass.
- `npm --prefix apify test` without a built bridge: 79 passed, 13 skipped
  (92 total; skips are the real-bridge security suite).
- Rust bridge built locally (rustup Rust 1.96.0, system deps via apt;
  `cargo build --release --locked`) and
  `EDGEREADER_BROWSER_BINARY=apify/browser/target/release/edgereader-browser
  npm --prefix apify test` re-run: **92 passed, 0 skipped** (8 files) —
  the 13 real-bridge security tests pass against the actual binary.
  `cargo test --locked`: **11 passed** (incl. shared IP-vector matrix).
- GitHub Actions at `aa5d863`: all workflows pass (Verify ×2 events,
  CodeQL) — see PR #27. Licensing migrated to Elastic-2.0 on this branch
  (`docs/release/LICENSING.md`); owner contributor-rights attestation
  remains a pre-merge gate.
- `npm run test:node`, `npm run test:transport`, `npm run test:policy`:
  pass (`result: ok`).
- `npm run build`, `node scripts/check-static-release.mjs`: pass.
- Docker/container lane: **not run in this environment** (no Docker);
  CI `actor-image` job is the container gate. Hosted Apify validation
  (standby routing, platform auth, Dataset) remains pending.

Remaining before release:

- Independently review the security-sensitive merge and test the actual hosted platform authentication, request routing and standby lifecycle. Do not remove application API-key authentication based on unverified platform assumptions.
- Container lane not run in this environment: `docker` is not installed
  (`docker: command not found`) and no daemon is available, so the CI
  `actor-image` job (default static image, server-mode health/auth,
  in-container hybrid rejection, memory benchmarks) remains the
  container gate. Do not claim container checks passed locally.
- Do not publish or enable pay-per-event charging until pricing and hosted behavior have been established. No billing has been implemented or validated.
