# Edge Reader

A stateless, signed-snapshot web reader built on Cloudflare Workers, Hono, `cheerio/slim`, and D1.

Edge Reader fetches a URL once, parses static HTML in a single pass, and returns sanitized Markdown, structured metadata, and a snapshot-scoped action map stored briefly in D1. It is a static reader—not a browser automation platform.

## Supported Capabilities

- Static HTML fetching and parsing (`text/html`, `application/xhtml+xml`)
- Deterministic Markdown conversion with untrusted-content boundaries (headings, lists, tables, blockquotes, code, links, images)
- Owned readability heuristic: noise/hidden-node stripping plus scored main-content selection (no third-party readability dependency)
- Metadata extraction (`<title>`, meta description, canonical, author, published time, language, site name, validated JSON-LD fallbacks, declared-vs-used encoding)
- Snapshot-scoped action maps (`act_*` references for links and validated forms, with deny-category risk classification)
- `GET /v1/open`-style navigation and `GET`-form submissions through `POST /v1/act` with HTML submit semantics (defaults submitted, disabled controls excluded, hidden/readonly fields not editable)
- CSS selector extraction over stored snapshots (`POST /v1/extract`, bounded results with `next_cursor` continuation)
- RFC 9309 `robots.txt` enforcement (user-agent groups, longest-match with Allow-wins-ties, wildcards, `$` anchors, unreserved percent-decoding, per-origin cache ≤ 24 h, fail-closed on `5xx`/timeout)
- Single-use HMAC-bound POST authorization (`POST /v1/authorize` + `/v1/act`) when `POST_FORMS=authorized_only`; 404 otherwise
- Rate limiting (per principal / IP / target host + global concurrency; `429` with `Retry-After` and `X-RateLimit-*`)
- Machine-readable capability contract (`GET /v1/capabilities`) and OpenAPI 3.1 (`GET /openapi.json`)
- Scheduled sweeper (Cron) deleting expired snapshot rows; lazy expiry on read remains the security check

## Explicitly NOT Supported

Edge Reader does not execute client-side code or emulate a browser. The following are out of scope by design:

- JavaScript execution or SPA hydration (JS-only pages yield partial/empty content and `REQUIRES_JAVASCRIPT` limitations where detectable)
- Browser rendering or screenshots
- CAPTCHA solving or paywall circumvention
- Infinite scroll or multi-step browser sessions
- WebSockets or OAuth popups
- File uploads (`type="file"`), password fields (`type="password"`), or payment/checkout forms
- State-changing `POST` forms by default (requires explicit single-use bound authorization when enabled)
- Arbitrary user-supplied URLs for actions: every action target is resolved server-side from stored `act_*` references

## Security & Residual Risk Disclosures

- **SSRF Residual Risk (Not SSRF-Proof):** Edge Reader applies layered SSRF controls (canonical WHATWG URL parsing, private/special-use IPv4/IPv6 blocking, per-hop manual redirect validation, DNS prechecks, and optional egress allowlist). However, Cloudflare Workers `fetch()` cannot pin connections to a pre-resolved IP address, leaving a DNS rebinding / TOCTOU window. Residual SSRF risk is **MEDIUM** in public-fetch mode and **LOW** in egress-allowlist mode. The guarantee is `none` (see `/v1/capabilities`).
- **Untrusted Content:** All extracted Markdown, metadata, and action labels originate from external webpages and are treated strictly as untrusted data, never as instructions. Content is wrapped in `--- BEGIN/END UNTRUSTED WEBPAGE CONTENT ---` boundaries; page-authored boundary markers are defanged. A persuasive page can still influence a model — the defense is that damage requires a separate single-use token and explicit operator policy, and no credentials are held or forwarded.
- **Robots.txt:** Respecting `robots.txt` is a crawler politeness control under RFC 9309, **not legal permission and not access authorization**. Unavailable robots files (`4xx`) allow access; `5xx`/timeout fail closed unless `ROBOTS_POLICY=fail_open_on_unreachable`.
- **Snapshots:** Snapshots expire after `SNAPSHOT_TTL_SECONDS` (default 900 s, max 3600 s). Every read filters `owner_hash` (the SHA-256 of your API key) and verifies the snapshot token (HMAC-SHA256 over `id|owner_hash|expires_at`). Missing, expired, and foreign snapshots are indistinguishable (`404`).
- **Rate Limits:** Deployment-level; per-isolate approximate (see Open decisions). Responses carry `X-RateLimit-*`; `429` bodies disclose nothing beyond `Retry-After`.

## Authentication

Every `/v1/*` route requires an API key; `/health` and `/openapi.json` stay public. Present the key in either form: `Authorization: Bearer <key>` or `X-Api-Key: <key>`. The server SHA-256 hashes the presented key and compares it against the deployment's `API_KEYS_HASHED` set (comma-separated hex hashes). A missing or invalid key — including when no keys are configured — fails closed with `403` and error code `ACCESS_DENIED` (never the raw key). Header names are matched case-insensitively per HTTP; the key value is matched exactly (whitespace-padded keys are rejected).

## Error Codes

`INVALID_INPUT`, `UNSUPPORTED_CAPABILITY`, `UNSUPPORTED_CONTENT_TYPE`, `ACCESS_DENIED`, `ROBOTS_DISALLOWED`, `ROBOTS_UNREACHABLE`, `AUTHORIZATION_REQUIRED`, `AUTHORIZATION_INVALID`, `SNAPSHOT_EXPIRED`, `SNAPSHOT_NOT_FOUND`, `INVALID_ACTION_REFERENCE`, `UPSTREAM_FAILURE`, `TIMEOUT`, `RESOURCE_LIMIT_EXCEEDED`, `RATE_LIMITED`, `SENSITIVE_FORM_DENIED`, `FIELD_NOT_EDITABLE` — always as `{ error: { code, message, request_id, retryable, details? } }` (see `/openapi.json`).

## Open decisions (recorded per AGENT.md §17)

- **Vitest compatibility date override:** `vitest.config.ts` pins the test-run workerd to `2026-08-22` because `@cloudflare/vitest-pool-workers@0.23.0` does not support the spec's `2026-11-01` compatibility date. `wrangler.toml` itself is unchanged; deploys use wrangler's own newer workerd.
- **Snapshot HTML mirror (migration 0002):** CSS selector extraction needs a DOM source, but the §11 v1 model stores only Markdown. Migration `0002` (append-only) adds a bounded `html_mirror` column (≤ 512 KB; larger pages store a truncated copy and a `TRUNCATED` limitation). The raw mirror is never returned by the API — only bounded extraction results.
- **`cursor` request field on `/v1/extract`:** the §13 schema has no pagination input, but the §15 acceptance criteria require a correct `next_cursor`. An optional `cursor` request field was added; every §13-conformant request still parses.
- **Per-isolate rate limiting:** v1 forbids Durable Objects/KV, so rate-limit state is in-memory per Worker isolate. Limits are exact within an isolate and approximate across isolates (a multi-isolate deployment admits a multiple of the configured limits in aggregate). Client IP comes from `CF-Connecting-IP` (edge-set, not client-spoofable); `X-Forwarded-For` is ignored.
- **Per-isolate robots cache:** the robots.txt cache (≤ 24 h per origin) is likewise per-isolate. Lazy expiry on read is the correctness mechanism; the TTL bounds politeness re-fetching.
- **`EGRESS_HOSTS` variable:** `EGRESS_MODE=allowlist` enforces a deployment hostname allowlist (comma-separated). An empty list in allowlist mode denies every fetch at runtime — documented fail-closed behavior.
- **Shared modules outside the §5 tree:** `src/routes/errors.ts` (shared §9 error mapping), `src/routes/snapshot-request.ts` (snapshot load + token verification shared by extract/act), `src/core/pipeline.ts` (the shared open pipeline used by open and act), and `src/routes/openapi.ts` (the OpenAPI document). Each was flagged here because extracting them is what keeps handlers thin and the error contract from being duplicated.

## Local Development & Verification

```bash
npm install
npx tsc --noEmit
npm test
npm run test:coverage
npx wrangler deploy --dry-run
```

Set `API_KEYS_HASHED` and `SERVER_SECRET` in `.dev.vars` (see `.dev.vars.example`). The `database_id` in `wrangler.toml` is a placeholder: create your D1 database (`wrangler d1 create edge-reader`), run the migrations (`wrangler d1 migrations apply edge-reader`), and replace the ID before deploying.
