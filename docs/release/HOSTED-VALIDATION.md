# Hosted-validation preparation (NOT executed)

Status: preparation only. No hosted run, deployment, publication, billing,
or charge has been performed or is authorized by this document. Execute
only with explicit owner authorization, in a private test workspace first.
**STOP boundary:** everything below the authorization line requires a
separate explicit owner go-ahead naming the exact operations in §C.3.

Candidate for this validation: `3b2989263ca800ecb44fe0555298631a7c6ae04d` (merge of PR #36) — Node.js 24 +
Apify, single-instance local SQLite, static-only production execution.
OxiBrowser remains isolated experimental research (production Actor
rejects `hybrid`/browser modes; default image has no bridge binary).

## Candidate evidence

[Verify](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/49198489241) and
[CodeQL](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/49198489226)
passed on this candidate. Record the resolved commit and private build ID before
testing. If a different commit is selected, refresh the CI evidence first.

## Historical evidence for PR #27

- [x] All GitHub Actions pass at merged head (Verify push + pull_request,
      CodeQL, SonarCloud) — runs 49053998405 / 49053998413 / 49053996158.
- [x] Root 328 tests, security subset 89, apify 92 with real bridge,
      cargo tests 11 — clean-worktree verification, counts in PR #27.
- [x] Owner accepted the residual moderate dependency advisories
      (css-what chain) at merge authorization (2026-12-13).

## Platform compatibility findings (official Apify docs, checked 2026-12-13)

Verified against docs.apify.com (Server Actors, container web server,
environment variables, actor.json reference, state persistence, compute
units, pricing) and the installed SDK 4.0.0 type surface:

- **Compatible:** `usesStandbyMode` + `webServerMcpPath: "/mcp"` are
  documented actor.json fields; memory fields are integers
  (256/256/256 lock is valid); `dockerContextDir: ".."` is the documented
  monorepo mechanism; server must listen on `ACTOR_WEB_SERVER_PORT` —
  implemented via `Actor.configuration.containerPort` (SDK v4 types
  confirm `containerPort` + `metaOrigin`, env `ACTOR_WEB_SERVER_PORT`
  default 4321; docs' `Actor.config.get(...)` snippets are legacy).
- **Compatible:** readiness probe is `GET /` with
  `x-apify-container-server-readiness-probe` — implemented probe-only.
  Platform strips the Apify token before forwarding; an Actor reading
  `Authorization` itself must use `X-Apify-Authorization` for the Apify
  token — our key header is `X-Api-Key`, unaffected.
- **Compatible:** batch input interface (`Actor.getInput()`), default
  Dataset (`Actor.openDataset()`/`pushData`) per-run, Node 24 images.
- **RISK — single-instance affinity is NOT platform-guaranteed.** Server
  Actors auto-scale: the platform starts/stops runs by load, stops runs
  after idle timeout, and on migration starts a replacement run and
  aborts the old one; server-disk state does not carry over (only
  Dataset/KV/RequestQueue persist). Our SQLite snapshots/tokens/rate
  limits are container-local, so an open→act sequence that spans an
  idle-stop, migration, or scale-out to a second run will fail closed
  (snapshot not found / token invalid) — safe, but a functional limit
  that hosted validation must measure (Phase G). **Standby interactive
  release is BLOCKED unless validation proves acceptable affinity for
  the intended traffic pattern; static batch is unaffected.**
- **Server memory/idle-timeout are platform-side settings** (Actor
  Settings → Server), not repo-enforced: validation must explicitly set
  server memory 256 MiB and record the idle timeout; standby runs are
  billed (own account) while waiting for requests until idle timeout.
- **Run timeout** must exceed the 5-minute batch budget + startup;
  confirm in run settings during validation.
- Stale surface fixed in prep: dataset schema no longer advertises the
  hybrid-only `execution` property (production never emits it).

## Hosted checklist (owner-authorized run only)

1. **Build acceptance:** private Actor build from repo-root context
   (`dockerContextDir: ".."`); confirm platform builds the LAST Docker
   stage (`runtime-static`, no `/usr/local/bin/edgereader-browser`).
2. **Batch mode:** run input `{"urls":["https://example.com/"]}` and one
   denied case (e.g. `http://127.0.0.1/`); expect one Dataset item per
   URL in order, `INVALID_INPUT` structured error for the denied case,
   no browser/hybrid field effect (`mode:"hybrid"` must fail the run).
3. **Standby mode:** confirm readiness probe (`GET /` +
   `x-apify-container-server-readiness-probe`) returns 200 before auth;
   `/health` 200; unauthenticated `/v1/capabilities` 403 (app API key
   still enforced — do not remove until platform auth + owner isolation
   are proven); MCP `tools/list` at `/mcp`.
4. **Single-instance check:** exactly one standby instance receives a
   full open→extract sequence; restart invalidates POST tokens
   (do not assert snapshot survival across container replacement).
5. **POST:** default `POST_FORMS=disabled` — `/v1/authorize` 404 and
   POST act denied. Any authorized-only trial needs a separate,
   explicit operator decision and audit record.
6. **Egress/robots:** one robots-disallowed and one private-IP target
   must produce structured denials with no upstream fetch side effects
   observable at the fixture.
7. **Metering:** confirm zero charging events (no pay-per-event, no
   synthetic-event billing change) — billing activation is a separate
   owner authorization, never part of validation.
8. **Teardown:** stop standby, delete test Actor run data, rotate any
   test API keys/secrets, record exact run IDs + timestamps (redacted)
   in the PR. Never paste secrets, keys, or page content.

## C. Proposed private validation configuration (NOT executed)

| Item | Proposed value |
|---|---|
| Actor | Private (not Store-listed), owner account, built from the exact candidate SHA above |
| Image | Default last Dockerfile stage `runtime-static` (Node 24 Alpine, no browser binary/libs) |
| Memory | 256 MiB (actor.json lock min=default=max; set same in Server settings) |
| Tenancy | Single-tenant (own account runs; owner pays platform usage) |
| Mode env | Batch default; standby via `usesStandbyMode` platform behavior (no `EDGE_READER_MODE` override needed hosted) |
| Secrets | `SERVER_SECRET` ≥32 random chars + test `API_KEYS_HASHED` via platform env/secret input — never committed, rotated after validation |
| POST | `POST_FORMS=disabled` (default), `ROBOTS_POLICY=fail_closed`, `EGRESS_MODE=public` |
| Instances | Exactly one standby run targeted; idle timeout = shortest practical (record value) |

### Cost estimate (ESTIMATE from official pricing, not measured)

Compute unit = 1 GB × 1 h; $0.20/CU on Free and Starter
(apify.com/pricing; pricing-and-costs table). At 256 MiB (0.25 GB):

- Standby run: ~$0.05 per hour of run lifetime (incl. idle wait).
- Batch runs of ~1 min: ~$0.001 each in compute; storage/transfer minor.
- Image builds: billed per build resource-minute (unknown exact build
  memory in console; budget a few cents per build).
- **Bounded validation envelope ≈ $0.25–$1.00 total** (1–2 builds,
  ~10 short batch runs, ≤1 h standby incl. idle). Hard backstop:
  Free-plan prepaid usage blocks further use when exhausted (no
  overage); on paid plans ALSO set the account monthly usage hard
  limit before starting. No pay-per-event events are charged to anyone
  (no PPE configured); data transfer/storage within these volumes is
  negligible. Actuals must be read from Console billing after runs and
  reported separately from this estimate.

### Initial hosted smoke test

Before launching the private build, verify that the account can enforce a maximum
of **$1 additional total usage**, including the build, batch, storage and standby
idle time. If the cap cannot be verified, leave the run pending.

Run one static batch against the permitted example page and check the Dataset
row for the expected URL and nonempty Markdown. Using the same build in Standby,
check authenticated REST capabilities, initialize MCP, list tools and call
`edge_open` on the example page. Record the run IDs, HTTP and MCP outcomes,
then stop Standby and record the actual usage. The wider checklist above covers
release qualification beyond this smoke test.

### C.3 Exact operations requiring explicit owner authorization

1. Creating the private Actor + first build (incurs build CUs).
2. Each batch run (typically <1 min, 256 MiB).
3. Starting standby (incurs CUs until idle timeout stops the run) and
   the REST/MCP curl/Kilo probe sequence against it.
4. Any `POST_FORMS=authorized_only` trial (separate decision; default
   validation keeps it disabled).

## Kilo Code MCP template (fill values at use time; never commit secrets)

Kilo Code remote MCP server entry for a validated standby Actor
(`ACTOR_STANDBY_URL` is stable across runs per platform docs):

```json
{
  "mcp": {
    "edgereader": {
      "type": "remote",
      "url": "https://<your-actor-name>.<your-apify-username>.apify.actor/mcp",
      "headers": {
        "Authorization": "Bearer <APIFY_API_TOKEN>",
        "X-Api-Key": "<EDGEREADER_CLIENT_KEY>"
      }
    }
  }
}
```

The platform consumes/strips the Apify `Authorization` token; EdgeReader
additionally requires its own `X-Api-Key`. Hosted validation (Phase E)
must confirm a real Kilo client completes initialize → tools/list →
`edge_open` against this shape before any release claim.

## Readiness verdicts (pre-hosted, evidence-bounded)

- **Static batch: READY TO VALIDATE** (Phases D/H executable as scoped).
- **Standby interactive (open→act sequences): BLOCKED pending Phase G**
  — platform scaling/idle/migration semantics conflict with
  container-local SQLite unless validation proves sufficient affinity;
  read-only standby use (open/extract within one run lifetime) still
  requires hosted confirmation. No distributed storage is introduced
  without separate owner approval.

## Rollback procedures

- **Hosted Actor misbehavior:** stop/disable the standby Actor version
  (platform console), revoke its test API keys (`API_KEYS_HASHED`), and
  rotate `SERVER_SECRET`. No data migration exists to undo: snapshots
  and tokens are process-local SQLite and perish with the instance.
- **Bad release:** revert to the previous Actor version/build in the
  platform console; code rollback is a normal `git revert` of the
  release merge on `main` (never force-push). LICENSE/ELv2 changes are
  not retroactively reversible for copies already distributed.
- **Secret compromise:** rotate `SERVER_SECRET` (invalidates all
  snapshot/POST tokens by construction) and API keys; audit logs for
  the exposure window. Tokens are single-use, ≤5 min TTL, and cleared
  at every startup, so rotation bounds exposure to live tokens only.
- **Resource limits:** Actor memory locked at 256 MiB in
  `apify/.actor/actor.json`; fetch profile 1 MiB encoded/decoded,
  5 s/hop + 10 s total per request (server profile), batch budget
  5 min/100 URLs. If hosted accounting differs, lower via server env
  only (`POST_FORMS` stays `disabled`; never raise limits from input).

## Known non-guarantees to re-confirm to stakeholders

- Snapshots/tokens/rate limits are process-local; one active instance.
- Robots is not legal permission; page content is untrusted data.
- SSRF protection is defense-in-depth (pinned transport), not a proof.
