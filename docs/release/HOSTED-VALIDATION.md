# Hosted-validation preparation (NOT executed)

Status: preparation only. No hosted run, deployment, publication, billing,
or charge has been performed or is authorized by this document. Execute
only with explicit owner authorization, in a private test workspace first.

Canonical candidate: PR #27 @ `aa5d863` — Node.js 24 + Apify,
single-instance local SQLite, static-only production execution.
OxiBrowser remains isolated experimental research (production Actor
rejects `hybrid`/browser modes; default image has no bridge binary).

## Preconditions (local gates already green at `aa5d863`)

- [x] All GitHub Actions pass at head (Verify push + pull_request, CodeQL).
- [x] Root 301 tests, security subset 89, apify 89 with real bridge,
      cargo tests 11 — counts in `docs/NODE-MIGRATION-STATUS.md`.
- [ ] Owner accepts moderate dependency advisories (css-what chain;
      see `SECURITY.md` residual note / PR #27 body) or directs a
      major-version change as a separate decision.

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
