# Edge Reader

A stateless, signed-snapshot web reader built on Cloudflare Workers, Hono, `cheerio/slim`, and D1.

Edge Reader fetches a URL once, parses static HTML in a single pass, and returns sanitized Markdown, structured metadata, and a snapshot-scoped action map stored briefly in D1. It is a static reader—not a browser automation platform.

## Supported Capabilities

- Static HTML fetching and parsing (`text/html`, `application/xhtml+xml`)
- Deterministic Markdown conversion with untrusted-content boundaries
- Metadata extraction (`<title>`, meta description, canonical, Open Graph, validated JSON-LD)
- Snapshot-scoped action maps (`act_*` references for links and validated `GET` forms)
- CSS selector extraction over stored snapshots (`POST /v1/extract`)
- RFC 9309 `robots.txt` enforcement (fail-closed on `5xx` or timeout)
- Machine-readable capability contract (`GET /v1/capabilities`) and OpenAPI 3.1 (`GET /openapi.json`)

## Explicitly NOT Supported

Edge Reader does not execute client-side code or emulate a browser. The following are out of scope by design:

- JavaScript execution or SPA hydration
- Browser rendering or screenshots
- CAPTCHA solving or paywall circumvention
- Infinite scroll or multi-step browser sessions
- WebSockets or OAuth popups
- File uploads (`type="file"`), password fields (`type="password"`), or payment/checkout forms
- State-changing `POST` forms by default (requires explicit single-use bound authorization when enabled)

## Security & Residual Risk Disclosures

- **SSRF Residual Risk (Not SSRF-Proof):** Edge Reader applies layered SSRF controls (canonical WHATWG URL parsing, private/special-use IPv4/IPv6 blocking, per-hop manual redirect validation, and DNS prechecks). However, Cloudflare Workers `fetch()` cannot pin connections to a pre-resolved IP address, leaving a DNS rebinding / TOCTOU window. Residual SSRF risk is **MEDIUM** in public-fetch mode and **LOW** in egress-allowlist mode.
- **Untrusted Content:** All extracted Markdown, metadata, and action labels originate from external webpages and are treated strictly as untrusted data, never as instructions.
- **Robots.txt:** Respecting `robots.txt` is a crawler politeness control under RFC 9309, not legal permission or access authorization.

## Authentication

Every `/v1/*` route requires an API key; `/health` stays public. Present the key in either form: `Authorization: Bearer <key>` or `X-Api-Key: <key>`. The server SHA-256 hashes the presented key and compares it against the deployment's `API_KEYS_HASHED` set (comma-separated hex hashes). A missing or invalid key — including when no keys are configured — fails closed with `403` and error code `ACCESS_DENIED` (never the raw key). Header names are matched case-insensitively per HTTP; the key value is matched exactly (whitespace-padded keys are rejected).

## Local Development & Verification

```bash
npm install
npx tsc --noEmit
npm test
npx wrangler deploy --dry-run
```
