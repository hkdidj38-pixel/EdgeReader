# EdgeReader — Remediation Baseline

- **Date:** 2026-12-03
- **Audited code under remediation:** branch `kilo/easy-rocket-mo6`, commit `af63e90` ("feat(core): implement MCP support and enhance security middleware"), which is exactly one commit on top of `main` @ `5a29c24` (merge of PR #4).
- **Remediation branch:** `remediation/audit-hardening` (created from `af63e90`).

## 0. Why this branch and not `main`

The audit prompt references `src/mcp/server.ts`, an MCP endpoint at `/mcp`, and middleware
registered "only for `/v1/*`". **None of that exists on `main`**: at `main`, `src/mcp/server.ts`
does not exist and `README.md` (§Phase table, line 523) documents Phase 5 (MCP + rate limiting)
as *"Planned / Not Yet Active — `security/rate-limit.ts` is scaffolded and unit-defined but not
mounted in `app.ts`"*. All 10 remote branches were inspected; `kilo/easy-rocket-mo6` is the only
branch containing `src/mcp/server.ts` and the only one where every audited finding is observable.
All findings below were therefore verified against `af63e90`. Nothing was implemented from an
unverified finding.

## 1. Baseline state

| Item | Result |
|---|---|
| Working tree | Clean (fresh clone; no unexplained local changes) |
| Typecheck (`npx tsc --noEmit`) | PASS |
| Lint (`npx biome check src tests vitest.config.ts`) | PASS (56 files, no issues) |
| Tests (`npx vitest run`) | **214/214 pass**, 20 files |
| Wrangler dry-run (`npx wrangler deploy --dry-run`) | PASS (see EDR-007 for the placeholder D1 id) |
| Existing commands | `npm run typecheck`, `npm run lint`, `npm run test`, `npm run test:security`, `npm run dry-run`, `npm run test:coverage` |

Dynamic probes run against `af63e90` (temporary probe suite, since removed; each probe is now a
permanent regression test in this remediation):

```text
PROBE-P0-1:  70 authenticated requests  -> ok=70 limited=0  (rate limiting never triggers)
PROBE-P0-1b: 70 unauthenticated reqs   -> limited=0        (no anonymous policy)
PROBE-P0-2:  5 MiB chunked JSON body   -> 400 INVALID_INPUT (body fully consumed; NOT 413)
PROBE-P0-2b: 5 MiB declared length     -> 413 (early Content-Length check works)
PROBE-P0-3:  5 MiB MCP body            -> 413 (MCP SDK default 4 MiB cap applies)
```

## 2. Findings

### EDR-001 (P0) — Rate limiting runs before authentication and is instantiated per request

- **File/lines:** `src/app.ts` (`createRateLimiter` inside `createApp`; rate-limit middleware
  registered for `/v1/*` **before** `authMiddleware`), `src/index.ts:10-12` (`createApp(env)` is
  called **per request**).
- **Observed behavior:**
  1. The rate-limit middleware reads `c.get("ownerHash")` — which is always `undefined` at that
     point because `authMiddleware` (which sets it) is registered *later* in the chain. Every
     caller, authenticated or not, is counted under the single pseudo-key `"anon"`.
  2. `src/index.ts` builds a fresh Hono app (and therefore a fresh limiter with fresh, empty
     buckets) for **every** request, so even the `"anon"` bucket can never accumulate.
  3. Probe: 70 consecutive authenticated requests → 0 rate-limited; 70 unauthenticated → 0.
- **Reproduction:** `SELF.fetch("/v1/capabilities")` × 70 with a valid `Bearer` key — no 429.
- **Impact:** No per-owner isolation (all callers share one bucket), no anonymous policy, no abuse
  protection at all; `RATE_LIMITED` (429) can never be emitted. The audit's requirement "two
  different owners receive separate rate-limit identities" is violated by construction.
- **Proposed minimal correction:** hoist one isolate-lifetime limiter (module scope, like the
  robots cache); register `authMiddleware` **before** the limiter; key per-owner buckets on the
  authenticated `principalHash`; give unauthenticated requests a separate anonymous IP policy on
  the auth-failure path; use only the edge-set `cf-connecting-ip` (never client-spoofable
  `x-forwarded-for`) for IP identity.
- **Regression test:** per-owner isolation (61st request per key → 429; second key unaffected),
  anonymous policy (121st unauthenticated request → 429), identity spoofing resistance, REST/MCP
  principal parity.

### EDR-002 (P0) — Request-body cap checks only the declared Content-Length

- **File/lines:** `src/app.ts` (size-limit middleware: `if (rawLen !== undefined) { … }` — the
  check is **skipped entirely** when the header is absent), `src/core/errors.ts` `readJson`
  (`c.req.json()` consumes the body with no byte accounting).
- **Observed behavior:** a 5 MiB JSON body sent with chunked transfer (no Content-Length) is
  fully consumed and answered `400 INVALID_INPUT` by schema validation — not `413`. A 5 MiB body
  with an honest declared length is correctly rejected early (`413`).
- **Reproduction:** `SELF.fetch("/v1/open", { method: "POST", body: ReadableStream-of-5MiB-JSON })`
  → 400, proving the full body was read.
- **Impact:** request-body DoS on every REST route via chunked transfer; the "4 MiB maximum" is
  not a bound on actual bytes consumed. MCP is *implicitly* covered today by the SDK's default
  `maxRequestBodySize` (4 MiB), but that is an implementation detail, not a stated guarantee.
- **Proposed minimal correction:** keep the early Content-Length rejection; add a capped
  streaming reader for REST (`readJson` reads the body in chunks, aborts and cancels the stream
  the moment actual bytes exceed the 4 MiB cap); set `maxRequestBodySize: 4 MiB` explicitly on
  the MCP transport.
- **Regression test:** below-limit, exactly-at-limit, above-limit (declared and chunked),
  missing Content-Length, aborted stream, malformed JSON, REST/MCP parity.

### EDR-003 (P0) — MCP endpoint bypasses middleware registered only for `/v1/*`

- **File/lines:** `src/app.ts` — rate-limit middleware and request-logging middleware are
  registered for `/v1/*` only; `authMiddleware` *is* registered for `/mcp*`; `src/mcp/server.ts`
  mints its own tool-error mapping.
- **Observed behavior:** structural — `/mcp` requests receive authentication but **not** rate
  limiting and **not** request logging. (Because of EDR-001 no surface is actually limited today,
  so the bypass is currently latent: it becomes a real bypass as soon as the limiter works.)
  Error mapping is done by throwing `new Error(JSON.stringify(...))` and relying on the SDK to
  convert the message channel into an `isError` result — it works, but it double-encodes errors
  and routes every failure through the exception channel.
- **Reproduction:** code inspection of registration patterns in `src/app.ts`; after EDR-001 is
  fixed, an MCP-only hammer would remain unlimited.
- **Impact:** once rate limiting functions, choosing `/mcp` over `/v1/*` would bypass it entirely;
  MCP traffic is invisible to request logging; no stack traces leak (SDK only forwards
  `error.message`), but internal error messages (e.g. raw D1 errors) can reach the client.
- **Proposed minimal correction:** register the identical middleware chain (logging → auth →
  rate-limit) for both `/v1/*` and `/mcp*`; map `ApiError` to a first-class
  `{ isError: true, content: [{ text: json({error}) }] }` result; map non-ApiError failures to a
  generic `UPSTREAM_FAILURE` payload with no internals.
- **Regression test:** MCP request rate-limited like REST; MCP request logged like REST;
  unauthenticated MCP → 403; oversized MCP body → 413; internal-error messages not leaked.

### EDR-004 (P1) — REST and MCP duplicate business logic with security-relevant drift

- **File/lines:** `src/mcp/server.ts` `handleAct`/`handleAuthorize`/`handleExtract` vs
  `src/routes/act.ts` / `src/routes/authorize.ts` / `src/routes/extract.ts`.
- **Observed behavior (the drift is already real):** `handleAct` is a ~120-line copy of the act
  route. The REST route consumes authorization tokens with a single atomic conditional
  `UPDATE … WHERE token_hash=? AND used=0 AND expires_at>? AND <all bindings>`; the MCP copy
  still uses the older two-step SELECT-then-UPDATE pattern, so the two surfaces do not even
  implement the same authorization semantics.
- **Reproduction:** compare the token-consumption block in `src/routes/act.ts` (atomic) with
  `src/mcp/server.ts` `handleAct` (non-atomic SELECT-then-UPDATE).
- **Impact:** authorization behavior differs by interface; future security fixes will be applied
  to one copy and silently miss the other.
- **Proposed minimal correction:** introduce shared application services
  (`src/services/{open,extract,act,authorize}-service.ts`) that both the HTTP adapters (routes)
  and the MCP adapter call. `open` is already shared via `core/pipeline.openUrl`; the new
  `open-service` becomes the single wiring point for outbound-destination limiting (EDR-005).
  Protocol-specific serialization stays in the adapters. This adds a directory outside the
  AGENT.md §5 tree and will be flagged in the PR per AGENT.md §5.
- **Regression test:** REST/MCP outcome parity for success, invalid input, missing snapshot,
  wrong owner, invalid action ref, authorization failure, and token replay (single-use enforced
  on both surfaces).

### EDR-005 (P1) — "Per-host" rate limiting keys on the EdgeReader service hostname; unbounded bucket map

- **File/lines:** `src/app.ts` (`const host = new URL(c.req.url).hostname` — the *Worker's own*
  hostname, identical for every request regardless of destination); `src/security/rate-limit.ts`
  (bucket `Map` has no size bound and no cleanup; `x-forwarded-for` accepted as IP identity);
  `src/core/fetcher.ts` (no destination-host guard on hops).
- **Observed behavior:** every request increments the same `host:edge-reader…` bucket; the
  destination website is never part of any key. An attacker rotating a spoofable
  `x-forwarded-for` can mint unlimited distinct bucket keys (memory growth within the isolate).
- **Reproduction:** code inspection + unit test of the limiter (destination is not an input to
  `check` today; the host key is derived from the inbound URL).
- **Impact:** no destination-specific limits (a client can hammer one victim site up to its
  per-key allowance with no per-destination ceiling); unbounded in-isolate memory growth.
- **Proposed minimal correction:** derive the host key **only** from the validated canonical
  outbound URL (never from headers), enforced inside `core/fetcher.ts` on **every hop** including
  redirects (same choke point that already revalidates SSRF per hop); bound the bucket map
  (expired-entry sweep + hard cap with oldest-first eviction); drop `x-forwarded-for`.
  Document that an in-memory Map is isolate-local best-effort, not a global limiter.
- **Regression test:** different destinations isolated; same destination shared; redirect hops
  each checked; invalid destination never reaches the limiter; bucket expiry; bucket capacity
  bound.

### EDR-006 (P1) — `EGRESS_MODE` advertises `allowlist` but implements nothing

- **File/lines:** `src/config.ts` (parses `allowlist|public`; the value is then read by no
  code), `src/routes/capabilities.ts:53` (advertises the mitigation
  `egress_allowlist_if_configured`), `wrangler.toml` (ships `EGRESS_MODE = "allowlist"` as the
  deployment default), `README.md` §config (line 179: "the fetch path currently does **not**
  branch on this value").
- **Observed behavior:** `EGRESS_MODE=allowlist` is the active default in `wrangler.toml`, and
  the whole integration suite successfully opens arbitrary public hosts under it — the mode has
  zero effect on egress. `/v1/capabilities` advertises an allowlist mitigation that cannot be
  configured, because no allowlist source (env var, table, or binding) exists anywhere.
- **Reproduction:** any lifecycle test runs with `EGRESS_MODE=allowlist` and fetches
  `https://93.184.216.34/...` successfully; flip the var to `public` — behavior identical.
- **Impact:** false security posture: an operator reading `wrangler.toml` or the capability
  contract reasonably concludes egress is allowlisted when the effective policy is
  public-plus-SSRF-gauntlet.
- **Proposed minimal correction (per audit §8):** no allowlist source exists and inventing one is
  out of scope — therefore **do not advertise the mode**: reject `EGRESS_MODE=allowlist` at
  config load with an explicit "not implemented in v1" error (fail closed), make `public` the
  shipped default, remove `egress_allowlist_if_configured` from the capabilities mitigation
  list, and update README/wrangler comments consistently.
- **Regression test:** `public` accepted; `allowlist` rejected with a clear error at load;
  capabilities no longer advertise the allowlist mitigation.

### EDR-007 (P2) — Cloudflare operational gaps

- **File/lines:** `wrangler.toml` (no `[triggers]`/`crons` section; `database_id =
  "00000000-0000-0000-0000-000000000000"` placeholder), `src/index.ts` (scheduled handler
  exists), `migrations/` (0001, 0002, 0003 — append-only, ordered, all applied by the test suite).
- **Observed behavior:**
  1. `src/index.ts` exports a `scheduled` handler that calls `deleteExpired`, but **no cron
     trigger is configured**, so in production it is never invoked; expired snapshots are only
     removed lazily when individually accessed (rows nobody re-reads linger, and unowned rows
     linger forever).
  2. The D1 `database_id` is an all-zeros placeholder — a deployment blocker that must be
     replaced with the real database id by the operator (cannot be fixed from inside the repo).
  3. Secrets: missing `API_KEYS_HASHED` fails closed (auth middleware denies everything) —
     verified by existing tests; missing `SERVER_SECRET` fails closed with a generic 500 on the
     first token mint (no data exposure).
- **Proposed minimal correction:** add `[triggers] crons = ["*/15 * * * *"]` (aligned with the
  900 s snapshot TTL); report the placeholder database id as a deployment blocker requiring
  manual action; add a scheduled-cleanup test.
- **Regression test:** scheduled handler deletes expired snapshots and leaves live ones.

## 3. Findings checked and NOT reproducible (no action)

| Audit claim | Verdict | Evidence |
|---|---|
| "Never trust a client-provided ownerHash" | No client-supplied owner input exists; identity is always the SHA-256 of the presented key | `src/middleware/auth.ts` — only `Authorization`/`X-Api-Key` are read; regression test added anyway (EDR-001) |
| MCP bypasses authentication | Not reproducible — `/mcp*` auth middleware is registered and tested (403 for unauthenticated) | `src/app.ts`; `tests/integration/mcp.test.ts:131` |
| MCP request-body size unprotected | Not reproducible today — the SDK transport's default `maxRequestBodySize` (4 MiB) enforces actual bytes | probe P0-3 → 413; the guarantee is made explicit in EDR-002 |
| IPv6 special-use gaps / prefix-based classification | Already fixed on this branch — CIDR-based IPv6 blocking shipped in `af63e90` | `tests/security/regression.test.ts` (22 blocked IPv6 cases × 2) |
| robots.txt cross-authority redirects | Already fixed on this branch (`onRedirect` authority check) | `src/security/robots.ts`; `tests/security/regression.test.ts` |
| Snapshot-token expiry not checked at access time | Already fixed on this branch (`verifySnapshotAccess` now checks `exp`) | `src/security/authorization.ts` |

## 4. Baseline verification commands

```bash
npm ci            # installs exactly package-lock.json (workerd binary included)
npx tsc --noEmit                       # PASS
npx biome check src tests vitest.config.ts   # PASS
npx vitest run                         # 214/214 PASS
npx wrangler deploy --dry-run          # PASS (placeholder D1 id noted in EDR-007)
```

## 5. Remediation order

1. EDR-001 (middleware order, per-principal + anonymous policy, isolate-lifetime limiter)
2. EDR-002 (actual-byte 4 MiB request-body cap, REST + MCP)
3. EDR-003 (shared middleware for `/v1/*` and `/mcp*`; first-class MCP error mapping)
4. EDR-004 (shared application services; MCP authorization-consumption drift closed)
5. EDR-005 (destination-host limiting per validated outbound hop; bounded buckets)
6. EDR-006 (honest EGRESS_MODE)
7. EDR-007 (cron trigger + scheduled-cleanup test; deployment blockers documented)

Each phase: failing regression test first, smallest correct change, focused tests, then the full
suite. Unrelated refactors are excluded.
