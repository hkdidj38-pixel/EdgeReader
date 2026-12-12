# Security Policy

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: **Security tab → "Report a vulnerability"** on this repository (`https://github.com/hkdidj38-pixel/EdgeReader/security/advisories`).

- Do **not** open a public issue for a suspected vulnerability.
- Include: the affected route or MCP tool, the request shape (redact keys/tokens), observed vs. expected behavior. A minimal reproducer is welcome.
- Raw API keys and `SERVER_SECRET` values never belong in a report.

## Supported versions

| Version | Supported |
|---|---|
| `v1.0.0` (pre-production, `main` branch) | yes |

There are no released tags yet; reports are triaged against `main`.

## Threat model

The threat-model table below is the one specified by `AGENT.md` §8.8, verified against `src/` on `main`. Every mitigation names the enforcing module.

| Threat | Severity | Mitigation (source) | Residual |
|---|---|---|---|
| SSRF → internal / cloud metadata | High | `core/url-policy.ts` (WHATWG canonicalization, scheme/port/credentials/hostname policy, 15 IPv4 + 13 IPv6 blocked CIDRs) + `security/ssrf.ts` (`resolve4`/`resolve6` precheck, all answers validated, fail-closed on error/timeout/empty/mixed) + `core/fetcher.ts` (per-hop revalidation, no credential forwarding) | **Medium** (`EGRESS_MODE=public`; see residual risks) |
| DNS rebinding / TOCTOU | High | DNS precheck + per-hop re-validation; **no** connect-time socket pinning is possible on Workers | Medium — `ssrf.guarantee: "none"` is published by `/v1/capabilities` |
| Redirect SSRF | High | `core/fetcher.ts`: `redirect: "manual"`, every hop re-canonicalized + prechecked before connecting, ≤ 5 hops; robots fetches reject cross-authority redirects | Low |
| URL parser differential | High | Single WHATWG `URL` parse; decisions on the canonical host only | Low |
| HTML parser DoS | Medium | `core/parser.ts` single `cheerio/slim` parse with 20,000-element cap; streaming byte caps in `core/fetcher.ts` | Low |
| Oversized body / gzip bomb | High | Streaming 2 MiB compressed + 3 MiB decompressed caps; 4 MiB request-body cap on actual bytes (REST + MCP transport); 500 KiB markdown/content caps | Low |
| Indirect prompt injection | High | `security/prompt-boundary.ts` UNTRUSTED boundaries + Markdown escaping; metadata as separate structured fields; no raw HTML passthrough; nothing auto-executes | Medium — documented, not "solved" |
| Destructive form action | High | `POST_FORMS=disabled` by default; single-use HMAC token bound to snapshot/action/origin/method/fields/principal (`security/authorization.ts`); deny categories enforced in `core/action-map.ts` | Low |
| Cross-origin POST | High | Denied by default (`SENSITIVE_FORM_DENIED`), even with a token | Low |
| Snapshot tampering / guessing | Medium | `crypto.randomUUID()` IDs; HMAC token over `{id, owner, exp}`; TTL + lazy expiry; owner filter on every read | Low |
| Cross-user snapshot access | High | `storage/snapshots.ts` filters `owner_hash` on every read; no listing endpoint; binding failure indistinguishable from `SNAPSHOT_NOT_FOUND` | Low |
| Credential leakage | High | No header forwarding; fixed outgoing headers; secrets stored only as SHA-256 hashes; no key/token/body values in logs | Low |
| Rate-limit bypass | Medium | Per-key (60/min) + per-IP (120/min) + concurrency (32) limits after auth; anonymous per-IP throttle on denials; bounded bucket map | Medium — isolate-local, best-effort (no Durable Objects in v1) |

## Known residual risks

These are deliberate, documented boundaries — not silent gaps:

1. **SSRF guarantee is `none`.** Cloudflare Workers `fetch()` resolves DNS at connect time; the application cannot pin the socket to the prechecked IPs. DNS rebinding / TOCTOU cannot be fully eliminated with Workers `fetch()` alone. v1 is defense-in-depth; for allowlist-grade egress control, deploy behind an egress-controlling proxy (`EGRESS_MODE=allowlist` is rejected at startup — EDR-006).
2. **Rate limiting is isolate-local.** No Durable Objects in v1; limits are best-effort within a single Worker isolate (per-process on the Node/Apify runtime). The per-destination-host limiter is enforced once per outbound page-mode hop against the canonical host (`checkHost()` wired into `core/fetcher.ts`); robots retrieval is exempt (cached per origin, policy-owned fetch path).
3. **Pending remediation items** (see [`reports/remediation-baseline.md`](reports/remediation-baseline.md)): EDR-003 (`/mcp*` lacks the per-principal limiter and request logger that `/v1/*` has), EDR-004 (MCP `edge_act` consumes POST tokens via a two-step check instead of the REST route's atomic `UPDATE`). EDR-005 (per-hop `checkHost()` enforcement) is implemented; the baseline report is retained as the historical record.
4. **Prompt injection is mitigated, not eliminated.** A persuasive page can still influence a model that ignores the UNTRUSTED boundaries; the defense of last resort is that state change requires a separately minted, single-use POST authorization token and no credentials are ever held or forwarded.
5. **No JavaScript execution.** JS-gated content (SPA shells, interactive anti-bot/WAF challenges) is not rendered, not detected (no `cf-mitigated` handling in v1), and not solved.

## Scope

**In scope:** the HTTP/MCP surface, URL/SSRF/robots controls, token minting and binding, snapshot isolation, and anything in `src/` that handles untrusted input.

**Out of scope:** your deployment's secret management, Cloudflare platform issues, and anything on the explicit non-goal list in `AGENT.md` §3 (browser rendering, CAPTCHA solving, paywall circumvention, and similar are permanent non-goals, not missing features).
