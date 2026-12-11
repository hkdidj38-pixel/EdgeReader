# S7 — Pure Apify consolidation: audit, migration matrix, and evidence

Status: **draft PR on `feature/pure-apify-consolidation`, based on the verified
cumulative release-candidate stack. Not merged, not published, no hosted run,
no billing, no Cloudflare resource changes.**

## 1. Baseline audit (Phase 1)

Verified 2026-12-11 against GitHub (`gh pr view`) and local ancestry
(`git merge-base --is-ancestor`):

- Linear stacked PRs, all OPEN, each based on the previous:
  `#14 main←S1(f1620e0) ← #15 S2(c8354ee) ← #16 S3(6002fd2) ← #17 S4(9eccf3e)
  ← #18 S4.1(aad2977) ← #19 S5(8dc10f0) ← #20 S5.1(2954f1c) ← #21 S5.2(bc54827)
  ← #22 S6(d4c8679)`.
- `main` = `83550db8c06ebd6495b7c7224affa95c1eb1b2ae` (PR #13 merge) is an
  ancestor of every stack head; cumulative RC head =
  `origin/release/s6-static-actor-preparation` =
  `d4c8679ad38c0c3dfd628a9fe79905a76ea4f689` (exact match to the reported
  baseline).
- CI at audit time: PRs #14–#16 and #18–#22 report CLEAN/success on their
  latest heads. PR #17 (head `9eccf3e`, pre-S4.1) shows historical FAILURE
  rollups — pre-existing and explained by the stacked-PR integration plan in
  `docs/release/INTEGRATION-PLAN.md` (S4.1 fixes live in #18); downstream
  heads containing those fixes are green.
- Consolidation branch `feature/pure-apify-consolidation` created from
  `d4c8679`. No main modifications.

## 2. Cloudflare dependency inventory & migration matrix

| # | Component (pre-S7 location) | Kind | Portable? | S7 disposition |
|---|---|---|---|---|
| 1 | `wrangler.toml` (name, compat date, `nodejs_compat`, `[vars]`, D1 binding `DB`, `migrations_dir`, hourly `[triggers]` cron) | Deploy config | n/a | **Preserved unchanged** for the legacy Worker. Apify runtime defaults mirror its `[vars]` in `buildNodeEnv`. |
| 2 | `worker-configuration.d.ts` generated `Env`/`D1Database` globals | Types | Replace | Untouched for Worker lane; shared code now types the binding structurally (`D1DatabaseLike` in `src/storage/store.ts`), so the Apify graph needs no Workerd globals. |
| 3 | D1 binding + `prepare/bind/run/first` + `meta.changes` in `src/storage/snapshots.ts` | Database | Semantic redesign | Behind the new `SnapshotStore` port (`src/storage/store.ts`); D1 impl kept (`createD1SnapshotStore`), `node:sqlite` impl added (`apify/src/sqlite-store.ts`). |
| 4 | Direct `DB.prepare` token SQL in `routes/act.ts`, `routes/authorize.ts`, `mcp/server.ts` (bypassing the snapshots-only-writer rule) | Database | Redesign | Consolidated into `insertAuthorizationToken` / atomic `consumeAuthorizationToken` on the port. MCP act upgraded from select-then-update to the REST path's single atomic conditional UPDATE. |
| 5 | `migrations/0001..0003` (D1 migrations) | Schema | Portable SQL, different runner | Embedded statement-for-statement in `SQLITE_MIGRATIONS` with `schema_migrations` tracking; equivalence test compares `sqlite_master` objects and `table_info` against the on-disk files. Migration files unchanged (append-only). |
| 6 | `src/index.ts` Worker `fetch` + `scheduled` handlers | Runtime lifecycle | Redesign | Preserved for Worker. Node lifecycle in `apify/src/server.ts` + `main.ts` (SIGTERM/SIGINT graceful close, hourly sweeper timer replaces cron). |
| 7 | Env bindings (`API_KEYS_HASHED`, `SERVER_SECRET`, public vars) | Config | Portable values, different source | `buildNodeEnv` reads process env with the same names/validation (`loadConfig` unchanged); secrets required, never defaulted. |
| 8 | Auth: hashed API keys, `ctx` owner hash | Auth | Portable | Unchanged middleware; same HMAC snapshot tokens (WebCrypto, works on Node 24). Hosted-Apify header guidance in `apify/src/server.ts`/`ACTOR.md`. |
| 9 | Rate limiting (`isolateRateLimiter`, per-key/IP/host + concurrency) | Limiting | Portable code, weaker scope | Unchanged semantics; document as per-process/per-run (was per-isolate). Client IP: Worker `cf-connecting-ip`; Node socket remote address via injected resolver. Never `x-forwarded-for`. |
| 10 | Robots in-memory `Map` cache (24 h/TTL, bounded housekeeping exists) | Cache | Portable | Unchanged. **No Worker Cache API (`caches.*`) usage existed** — verified by grep; nothing to replace. Cache is per-process on both runtimes (pre-existing caveat). |
| 11 | Worker `fetch` default transport + `DecompressionStream` default decoder in `core/fetcher.ts`/`body-codec.ts` | Transport | Already ported S2/S3 | Node runtime injects the pinned transport + zlib/Brotli decoder via env wiring (`transportDepsFromEnv`); Worker defaults untouched. |
| 12 | `wrangler dev/deploy/dry-run`, `scripts/quickstart.mjs` D1 provisioning | Tooling | Worker-only | Preserved for the legacy deployment; Apify path uses Docker/Actor builds. Not in the Apify dependency graph. |
| 13 | Tests: `@cloudflare/vitest-pool-workers`, `cloudflare:test` (`SELF`, `applyD1Migrations`, `env`), Miniflare bindings, `wrangler.toml?raw` cron assertion | Tests | Worker-only | Preserved and still green (272 tests). New Node-lane tests in `apify/tests/` (sqlite-store, durable-store, server incl. real HTTP + MCP). No security assertions removed. |
| 14 | CI `worker` lane (`npm ci`, lint, typecheck, test, security, `wrangler deploy --dry-run`) | CI | Mixed | Unchanged and green locally. Actor/container lanes extended with a server-mode container step. |
| 15 | MCP via `WebStandardStreamableHTTPServerTransport` | Transport | Portable (web-standard) | Unchanged handler; served over `@hono/node-server` in Node and Workerd fetch in Worker. Tools identical. |
| 16 | Snapshot persistence in D1 (single-writer, globally consistent) | Storage | **Not fully portable** | See §3 — SQLite (local txn) + KV (durable content); documented guarantee gaps. |
| 17 | `public/index.html` static landing | Assets | n/a | Untouched (not mounted by the app; no `[assets]` in wrangler.toml pre-existing). |
| 18 | `@cloudflare/vitest-pool-workers`, `wrangler` devDeps | Tooling deps | Worker-only | Kept for the legacy lane; absent from the Apify production graph (verified: built Apify bundle contains zero `D1Database`/`wrangler`/`@cloudflare` references). |

## 3. Persistence architecture & honest guarantee delta (Phases 2–3)

- **Local tier — SQLite (`node:sqlite`, `DatabaseSync`):** bounded local
  transactional state in one file per run (`$APIFY_LOCAL_STORAGE_DIR/edgereader.sqlite`,
  WAL, `synchronous=FULL`, `busy_timeout=5000`, FK on). Serialized synchronous
  access, pre-prepared parameterized statements, no extra dependency. The
  file is **never shared or synchronized between runs**.
- **Durable tier — Apify Key-Value Store:** each acknowledged snapshot row is
  written to `snapshot_<id>` in the default KV store after the SQLite insert;
  KV failure deletes the SQLite row and throws (no acknowledged snapshot
  without a durable copy; writes idempotent by key). Reads fall back
  SQLite → KV with shape validation, owner check, and expiry check before
  hydration. Corrupt/expired KV records fail closed and are purged.
- **Batch results — Apify Dataset** (unchanged): one structured item per URL.
- **Guarantee gaps vs D1 (explicit, not silent):**
  1. *Authorization tokens are process-local.* They are not mirrored to KV:
     after a restart (or on another run) an outstanding POST token is unknown
     and POST fails closed (`AUTHORIZATION_INVALID`). D1 made tokens durable
     across isolates; Apify KV offers no compare-and-swap in the SDK surface
     used here, so cross-instance single-use cannot be preserved safely.
     Availability is weaker; safety (single-use within the owning process,
     atomic conditional consume) is not.
  2. *Cross-run snapshot visibility is read-through KV hydration,* not a
     globally consistent database. Snapshot ids are fresh UUIDs (write-once
     keys), so concurrent runs cannot lose each other's snapshots; a same-id
     rewrite would be last-writer-wins.
  3. *Rate limiting is per-run* (see §5), as it was per-isolate.
- Single-writer SQLite backup/restoration was evaluated and rejected as the
  durability mechanism (shared-file sync is unsafe); KV mirror + hydration is
  the bounded alternative above.

## 4. Dual execution (Phases 4–5)

Verified against current Apify docs (Server Actors, actor.json reference) and
the installed SDK v4 surface (`Actor.configuration.containerPort/metaOrigin`;
the docs' `Actor.config.get(...)` spelling does not exist in v4 types):

- **Batch:** `metaOrigin != STANDBY` → existing input flow (validated input →
  static/hybrid router → Dataset). Behavior byte-identical for existing
  inputs; all pre-existing Actor tests pass unchanged.
- **Server:** `usesStandbyMode: true` in `actor.json`; when
  `metaOrigin === "STANDBY"` (or `EDGE_READER_MODE=server` locally) the Actor
  serves the shared Hono app via `@hono/node-server` on
  `Actor.configuration.containerPort` (`ACTOR_WEB_SERVER_PORT`, default 4321),
  answers the platform readiness probe at `/`
  (`x-apify-container-server-readiness-probe`), and shuts down gracefully on
  SIGTERM/SIGINT. `webServerMcpPath: "/mcp"` exposes MCP.
- Routes preserved: `/v1/open`, `/v1/act`, `/v1/extract`, `/v1/capabilities`,
  `/health`, `/mcp` (`edge_open`/`edge_act`/`edge_extract`, plus
  `edge_authorize` only when authorized POST is operator-enabled). `/openapi.json`
  is new (static description; it did not exist pre-S7 — README previously
  noted it as a pending Phase-6 gap).
- State-changing form execution remains **disabled by default**
  (`POST_FORMS=disabled`); `/v1/authorize` is not mounted in that mode.

## 5. Security parity (Phases 7–8)

Preserved and re-verified by the existing suites (Worker 272 incl. security
87; Node transport 25 checks; policy 26 checks; document core checks):

- Canonical URL validation, connection-time IP enforcement (pinned Node
  transport: resolve-once, classify-all, dial-IP, TLS `rejectUnauthorized`),
  redirect re-validation + per-destination robots, robots fail-closed,
  credential non-forwarding, encoded/decoded byte caps (1 MiB/1 MiB Actor
  profile now also on the Node server; Worker profile unchanged at
  2 MiB/3 MiB), timeouts, decompression bounds, HMAC snapshot + POST tokens,
  owner isolation on every read, UNTRUSTED wrapping, request-body caps.
- OxiBrowser hybrid path is untouched (same pinned bridge, gate env, static-first
  routing, fixture/allowlist gating; arbitrary-URL browser execution still
  disabled; static image still contains no bridge binary). No changes to
  `apify/browser/**` in this PR.
- **Rate-limit scope caveat (unchanged honesty):** limits are per-process.
  On Apify the platform additionally rate-limits per user account at the edge,
  but that is not equivalent to per-API-key global limiting and is not claimed
  as such.

## 6. Resources (Phase 9) — measured locally, 2026-12-11

Node v24.22.1 host; container numbers from a locally built `runtime-static`
image (see caveat). Memory target and Actor profile unchanged (256 MiB locked
in `actor.json`; 1 MiB/1 MiB fetch caps; sequential batch).

| Scenario | Measurement | Result |
|---|---|---|
| Batch (existing `scripts/memory-benchmark.mjs`, actor profile, tuned) | VmHWM over fixtures incl. 100×~1 MiB | peaks ≤ 143.3 MiB |
| Server bundle steady state (local process, 100 health/capabilities hits) | `/proc/<pid>/status` VmHWM | 112,576 KiB (~110 MiB) |
| Server container `--memory=256m` (health, probe, capabilities, real `POST /v1/open https://example.com/`) | cgroup `memory.peak` | 167,473,152 B (~159.7 MiB) |
| Batch container `--memory=256m` | dataset item written; non-root uid 1000 | OK |

Caveat: no Docker daemon was available in the sandbox initially; Docker was
installed locally and the daemon run with `vfs` + `--network=host`. The
sandbox egress proxy presents a custom CA, so the local image was built from
a temporary Dockerfile variant injecting the host CA bundle; the shipped
`apify/Dockerfile` is unchanged and must be (and in CI will be) built in a
clean environment. The full browser (`runtime`) image was not built locally;
CI's `actor-image` lane is the gate for it (its Dockerfile stages are
unchanged except bundle contents).

## 7. Repository layout (Phase 10)

Deliberately minimal: the existing two-package layout is kept as the single
canonical structure — shared runtime-neutral core under `src/` (one security +
extraction implementation), Apify-specific runtime under `apify/src/`
(batch router, pinned transport, browser adapter, SQLite/KV stores, server),
Worker entry/config/D1 adapter retained as the legacy deployment until
owner-approved decommissioning. No new frameworks, ORM, or services. The only
new production dependency is `@hono/node-server` (Apify package) plus
`@types/node` (dev). Rollback = revert this PR's commits; Worker deployment
capability is untouched throughout.

## 8. Verification summary (Phase 11)

Local (this sandbox, Node 24.22.1):

- Worker lane: lint, typecheck, `npm test` **272 passed**, `test:security`
  **87 passed**, `wrangler deploy --dry-run` OK.
- Node lanes: `typecheck:node`, document checks, transport typecheck + 25
  checks, policy 26 checks — all OK.
- Apify: typecheck OK; tests **67 passed / 13 skipped** (browser-security
  suite skipped locally — requires the Rust bridge binary, built in CI);
  new suites: sqlite-store (schema equivalence vs migration files, owner
  isolation, lazy expiry, atomic token consume/replay), durable-store (KV
  hydration after SQLite loss, rollback on KV failure, corrupt/expired
  fail-closed, token non-survival), server (real HTTP: probe, health,
  openapi, auth, capabilities 1 MiB profile, open→extract, cross-owner 404,
  restart durability, MCP tools/list + edge_open) — 21 new tests passing.
- Bundle: `esbuild` build OK (1.9 MB); zero Cloudflare/D1/wrangler references
  in the Apify bundle; batch + server smoke runs of the built bundle OK.
- Containers: `runtime-static` built and run under `--memory=256m` for both
  batch and server modes (above). **Not** verified locally: full `runtime`
  (browser) image build, Rust bridge tests (13 skipped), hosted Apify
  behavior of any kind.
- `scripts/check-static-release.mjs` extended (standby + MCP path checks) — OK.

## 9. Release/billing posture & decommissioning proposal (Phases 12–13)

- Pay-Per-Event remains a **proposal only** (`docs/release/COST-MODEL.md`):
  no `pushData` event charging was added, no pricing configured, nothing
  published, no hosted execution, no spend.
- **Cloudflare decommissioning proposal (owner decision, not executed):**
  after (a) the stacked PRs #14–#22 land in the owner's chosen order, (b) this
  consolidation merges, and (c) a private hosted Server Actor validation run
  passes, the owner may decommission the Worker by removing the deployment
  (Worker script, D1 database, cron trigger, secrets) in the Cloudflare
  dashboard/GitHub integration. Until then the Worker path stays deployable
  and bit-for-bit the pre-S7 behavior on its own lane. No Cloudflare resource
  was touched by this work.

## 10. Remaining blockers / owner decisions

1. Merge order for the open stack (#17 needs the S4.1 fold per
   `INTEGRATION-PLAN.md`) and whether this consolidation targets `main` after
   the stack lands or the S6 branch meanwhile (draft PR base set to the S6
   release branch so the diff stays reviewable now).
2. Hosted validation authorization (private Server Actor + batch run) —
   required before any publication/pricing decision; not performed here.
3. Whether POST forms should ever be enabled on the Apify runtime
   (`POST_FORMS=authorized_only`) knowing tokens are process-local.
4. Whether per-run rate limiting is acceptable for the hosted tenancy model
   chosen (single- vs multi-tenant Server Actor), or a platform-level limiter
   design is required first.
5. Cloudflare decommissioning timing (see §9) — separate owner decision.
