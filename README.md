# Edge Reader

A stateless, signed-snapshot web reader built on Cloudflare Workers, Hono, `cheerio/slim`, and D1.

Edge Reader fetches a URL once, parses static HTML in a single pass, and returns sanitized Markdown, structured metadata, and a snapshot-scoped action map stored briefly in D1. It is a static reader—not a browser automation platform.

## Feature Status

| Capability | Status |
|---|---|
| URL validation + SSRF (IPv4/IPv6, canonical WHATWG host) | Tested |
| DNS precheck (mixed/empty/timeout fail-closed) | Tested |
| Streaming fetch (redirects, timeouts, compressed+decompressed caps) | Tested |
| RFC 9309 robots parsing/matching + per-origin cache | Tested |
| Static HTML parsing (single pass, element cap) | Tested |
| Main-content readability heuristic + fallback | Tested |
| HTML → Markdown (structure, escaping, byte cap) | Tested |
| Metadata extraction (title/meta/OG/canonical/JSON-LD) | Tested |
| CSS-selector extraction (bounded) | Tested |
| Snapshot-scoped action map (links + GET/POST forms) | Tested |
| D1 snapshot persistence + TTL + owner isolation | Integration verified |
| HMAC snapshot references (versioned, expiry-bound) | Tested |
| Single-use POST authorization (binding + atomic consume) | Tested (units); default-disabled path integration verified |
| REST lifecycle OPEN → SNAPSHOT → EXTRACT → ACT → NEW SNAPSHOT | Integration verified |
| `GET /v1/capabilities`, `GET /health` | Integration verified |
| TypeScript / Biome / build | Verified |
| Deployment to live Workers | Not verified (no deploy performed) |

Status legend: **Planned** = not implemented · **Implemented** = code exists · **Tested** = relevant tests pass · **Integration verified** = full lifecycle passes against the real Worker with a mocked network boundary · **Deployment verified** = tested in deployed Workers.

## Supported Capabilities

- Static HTML fetching and parsing (`text/html`, `application/xhtml+xml`)
- Deterministic Markdown conversion with untrusted-content boundaries
- Metadata extraction (`<title>`, meta description, canonical, Open Graph, validated JSON-LD)
- Snapshot-scoped action maps (`act_*` references for links and validated `GET`/`POST` forms)
- CSS selector extraction over stored snapshots (`POST /v1/extract`)
- RFC 9309 `robots.txt` enforcement (fail-closed on `5xx` or timeout)
- Machine-readable capability contract (`GET /v1/capabilities`)
- Single-use, HMAC-bound `POST` authorization when `POST_FORMS=authorized_only`

## Explicitly NOT Supported

Edge Reader does not execute client-side code or emulate a browser. The following are out of scope by design:

- JavaScript execution or SPA hydration
- Browser rendering or screenshots
- CAPTCHA solving or paywall circumvention
- Infinite scroll or multi-step browser sessions
- WebSockets or OAuth popups
- File uploads (`type="file"`), password fields (`type="password"`), or payment/checkout forms
- State-changing `POST` forms by default (requires explicit single-use bound authorization when enabled)

## REST API

Every `/v1/*` route requires an API key (`Authorization: Bearer <key>` or `X-Api-Key: <key>`); only `GET /health` stays public. Errors use a consistent envelope:

```json
{ "error": { "code": "ROBOTS_DISALLOWED", "message": "…", "request_id": "req_…", "retryable": false } }
```

### `POST /v1/open`
Body: `{ "url": "https://example.com/page" }`
Runs validation → SSRF → robots → bounded fetch → parse → readability → Markdown → metadata → action map → persist → sign. Returns `{ "snapshot": { … }, "snapshot_token": "v1.…" }`.

### `POST /v1/extract`
Body: `{ "snapshot_id": "…", "snapshot_token": "…", "selectors": ["h1"], "max_results": 100 }`
Verifies token + ownership + expiry, then runs bounded CSS extraction over the stored sanitized content.

### `POST /v1/act`
Body: `{ "snapshot_id": "…", "snapshot_token": "…", "action_ref": "act_…", "fields": { … }, "authorization_token": "…" }`
Resolves the action **reference** (never a client URL), enforces destination security + robots, executes only the supported method, and returns a new snapshot. `POST` actions require a valid single-use authorization token.

### `POST /v1/authorize`
Registered only when `POST_FORMS=authorized_only` (otherwise `404`). Body: `{ "snapshot_id": "…", "action_ref": "act_…", "fields": { … } }`. Mints a single-use, HMAC-bound token (5-minute expiry) stored as a SHA-256 hash.

### `GET /v1/capabilities`
Returns the machine-readable capability + limits + SSRF residual-risk contract. Only implemented behaviour is advertised.

### `GET /health`
Liveness only: `{ "status": "ok", "version": "1.0.0" }`. No auth, no upstream calls.

## Configuration

`wrangler.toml` `[vars]` (deployment-level only; no per-request overrides):

| Var | Values | Default |
|---|---|---|
| `POST_FORMS` | `disabled` \| `authorized_only` | `disabled` |
| `ROBOTS_POLICY` | `fail_closed` \| `fail_open_on_unreachable` | `fail_closed` |
| `EGRESS_MODE` | `allowlist` \| `public` | `allowlist` |
| `ALLOW_SINGLE_LABEL_HOSTS` | `true` \| `false` | `false` |
| `SNAPSHOT_TTL_SECONDS` | 1–3600 | `900` |

Secrets (never committed): `API_KEYS_HASHED` (comma-separated SHA-256 hex of allowed API keys) and `SERVER_SECRET` (HMAC key for snapshot/authorization tokens). Local values live in `.dev.vars` (gitignored); production uses `wrangler secret put`.

## D1 Migrations

Migrations are append-only. Apply with `wrangler d1 migrations apply edge-reader` (or the `migrations/` files are applied by the test pool). Shipped migrations:

- `0001_initial.sql` — `snapshots` + indexes
- `0002_authorization_tokens.sql` — single-use POST token store
- `0003_snapshot_content_html.sql` — sanitized content for CSS extraction

## Authentication

Every `/v1/*` route requires an API key; `/health` stays public. Present the key in either form: `Authorization: Bearer <key>` or `X-Api-Key: <key>`. The server SHA-256 hashes the presented key and compares it against the deployment's `API_KEYS_HASHED` set (comma-separated hex hashes). A missing or invalid key — including when no keys are configured — fails closed with `403` and error code `ACCESS_DENIED` (never the raw key). Header names are matched case-insensitively per HTTP; the key value is matched exactly (whitespace-padded keys are rejected).

## Local Development & Verification

```bash
npm install
npx tsc --noEmit
npm run lint
npm test
npm run test:security
npx wrangler deploy --dry-run
```

## Security & Residual Risk Disclosures

- **SSRF Residual Risk (Not SSRF-Proof):** Edge Reader applies layered SSRF controls (canonical WHATWG URL parsing, private/special-use IPv4/IPv6 blocking, per-hop manual redirect validation, and DNS prechecks). However, Cloudflare Workers `fetch()` cannot pin connections to a pre-resolved IP address, leaving a DNS rebinding / TOCTOU window. Residual SSRF risk is **MEDIUM** in public-fetch mode and **LOW** in egress-allowlist mode. The SSRF guarantee is **none**; protection is defense-in-depth.
- **Untrusted Content:** All extracted Markdown, metadata, and action labels originate from external webpages and are treated strictly as untrusted data, never as instructions. Page content is wrapped in `BEGIN/END UNTRUSTED WEBPAGE CONTENT` boundaries and Markdown-escaped.
- **Robots.txt:** Respecting `robots.txt` is a crawler politeness control under RFC 9309, not legal permission or access authorization. An unavailable robots file is never silently treated as permission (4xx → allow + `unavailable`; 5xx/timeout/network → fail closed unless configured open).
- **POST:** Disabled by default. When enabled, state-changing acts require a single-use, HMAC-bound token minted by `/v1/authorize`, bound to snapshot/action/origin/method/fields/principal/expiry and atomically consumed. Sensitive categories (password/file/payment/destructive/cross-origin) remain denied.

## Open Decisions

- Added `src/core/pipeline.ts` (shared OPEN/ACT orchestration) and `src/core/errors.ts` (error taxonomy + Hono `onError`) to avoid duplicating the pipeline across routes; both keep the one-job-per-file rule.
- Added append-only migrations `0002` (authorization tokens) and `0003` (sanitized content HTML) — `0003` is required because CSS extraction needs a stored DOM that the Markdown projection cannot provide.
- `nodejs_compat` is retained because `node:dns` is one SSRF precheck layer.
- The test pool pins a `compatibilityDate` (`2026-08-22`) inside `vitest.config.ts` only; `wrangler.toml` itself is unchanged.
- `AGENT.md` is the build specification and is intentionally not edited.
