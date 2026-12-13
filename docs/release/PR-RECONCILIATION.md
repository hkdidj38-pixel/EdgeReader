# PR reconciliation matrix — canonical PR #27

As of PR #27 integration head (merge of latest `main` into
`refactor/node-apify-only`; base `main` advanced only by two LICENSE
commits, `3048f5d`/`1527101`, merged with semantic LICENSE resolution —
see `docs/release/LICENSING.md`).
Verified with `git merge-base --is-ancestor <pr-head> <pr27-head>` and
`git rev-list --count HEAD..<pr-head>` for every open PR in the stack,
re-checked at the integrated head: every head below remains an ancestor
with 0 unique commits. Preservation was re-verified in the integrated
tree (finding evidence below re-grepped at final head), not assumed
from ancestry alone. No commits were cherry-picked blindly.

| PR | Head branch | Head | Ancestor of #27? | Commits only on PR | Disposition |
|---|---|---|---|---|---|
| #19 | `feature/s5-oxibrowser-hybrid` | `8dc10f0` | yes | 0 | Incorporated. OxiBrowser bridge + adapter + hybrid router retained experimental/test-only; production Actor rejects hybrid (see Phase 3 note). |
| #20 | `fix/s5-browser-network-security` | `2954f1c` | yes | 0 | Incorporated. In-bridge enforcing proxy (pinned tier) retained in bridge; not a production execution path. |
| #21 | `fix/s5-complete-browser-containment` | `bc54827` | yes | 0 | Incorporated. Vendored WS-disable patch, shared IP-classification vectors, `runtime-static` target retained. |
| #22 | `release/s6-static-actor-preparation` | `d4c8679` | yes | 0 | Incorporated and preserved (below). |
| #24 | `feature/pure-apify-consolidation` | `8e3680a` | yes | 0 | Superseded by #27. Its server/KV design was further changed by #26 and then by the Node migration (local SQLite only, Worker lane removed). |
| #26 | `fix/apify-server-audit-2026-12-11` | `493a81c` | yes | 0 | Incorporated (finding table below); F2/F4 KV aspects intentionally superseded. |
| #27 | `refactor/node-apify-only` | `bc39c76` | — | — | Canonical implementation. Only PR targeting `main`. |

## #26 findings (F1–F14) in current #27 tree

| Finding | Status in #27 | Evidence |
|---|---|---|
| F1 socket client-IP, no header fallback on Node | present | `apify/src/server.ts` `nodeClientIp` (socket `remoteAddress` only); spoofed `cf-connecting-ip` real-HTTP test in `apify/tests/server.test.ts` |
| F2 named KV store required | **superseded** | Owner decision: single-instance local SQLite only. KV durable layer deleted in #27 follow-up `c4f8628`; tokens invalidated at startup, snapshots not guaranteed across container replacement (`BOUNDARIES.md`). Not reintroduced. |
| F3 strict snapshot-row validation | present (SQLite boundary) | `isValidSnapshotRow` in `src/storage/store.ts`, enforced on insert; NaN/unparseable expiry fails closed in `apify/src/sqlite-store.ts` |
| F4 KV-first ordering / pending writes / KV delete retry | **superseded** with F2 | Atomic SQLite purge (single transaction) retained in `deleteExpired` |
| F5 trailing-dot host normalization | present | `src/core/url-policy.ts` (strip root dots) + tests |
| F6 bounded DOM depth | present | `MAX_DEPTH = 256` iterative check in `src/core/parser.ts` |
| F7 pinned-tier proxy port gate [80,443] | present (bridge) | `apify/browser/src/main.rs` `allowed_ports` tests |
| F8 `runtime-static` default/last Docker stage | present | `apify/Dockerfile` last stage; asserted by `scripts/check-static-release.mjs` + CI container lane |
| F9 readiness probe GET `/` only | present | `isApifyReadinessProbe` in `apify/src/server.ts` + tests |
| F10 batch time budget (5 min) + hybrid-loop parity | present | `ACTOR_BATCH_TIME_BUDGET_MS` in `apify/src/router.ts`, reused by `hybrid-router.ts` |
| F11 cleanup-interval clamp, graceful drain, storage-dir validation | present | `MIN/MAX_CLEANUP_INTERVAL_MS`, `startEdgeReaderServer` close drain + pending-task wait, `resolveStorageDir` |
| F12 OpenAPI validity/coverage | present | `src/routes/openapi.ts`, `tests/unit/openapi.test.ts` |
| F13 per-host rate limiting | present | `checkHost` in `src/security/rate-limit.ts`, wired in fetcher + REST/MCP parity test |
| F14 consolidation-doc corrections | present, historical | `docs/pure-apify-consolidation.md` banner-marked superseded in #27 |

## #22 static-release items preserved

- `apify/.actor/actor.json`: `actorSpecification 1`, memory locked
  min=default=max=256 MiB, `dockerContextDir: ".."`, dataset schema linked,
  `usesStandbyMode` + `webServerMcpPath: /mcp` (added by #24/#26 stack).
- `docs/release/STATIC-ACTOR.md` release contract, `apify/ACTOR.md` store
  readme (promotion/billing explicitly not implemented).
- `scripts/check-static-release.mjs` + CI step; `browserGateFromEnv`
  requires the configured binary to exist (`existsSync` in
  `apify/src/browser-adapter.ts`).
- Economics doc (`docs/release/COST-MODEL.md`) remains a proposal only;
  no charging code exists in the production runtime.

## #24 superseded implementations

Pure-Apify consolidation (#24) and its Worker-lane preservation are
history in #27 (ancestor `8e3680a`). Superseded specifics: legacy Worker
entry/`wrangler.toml`/D1 migrations (deleted on #27), KV snapshot
mirroring (deleted, see F2), per-run default KV assumptions. The
storage port, SQLite store, standby server and pinned transport from
that stack are retained in evolved form.

## Closure order (after owner-approved merge of #27)

1. Merge #27 to `main` with a merge commit (preserves stacked ancestry;
   do not squash — squash would orphan the ancestor relationships).
2. Verify resulting `main` tree + CI; confirm security fixes and ELv2
   licensing survived (LICENSE copyright line + full text).
3. Inspect actual status of #19/#20/#21/#22/#24/#26 — GitHub may
   auto-mark ancestor PRs merged; close only those still open,
   as superseded by #27, in order: #24, #26, #22, then #19, #20, #21.
4. No PR in the stack should be merged individually. (Recommendation
   only — merges/closures require explicit owner approval.)
