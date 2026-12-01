# Security Policy — Edge Reader

Threat-model summary (AGENT.md §8.8). Residual risk is documented, not "solved".

| Threat | Severity | Mitigation | Residual |
|---|---|---|---|
| SSRF → internal/metadata | High | Canonical URL validation, IP classification (§8.2), DNS precheck, per-hop redirect re-validation, egress allowlist mode, no credential forwarding | **Medium** (public mode) / Low (allowlist mode) |
| DNS rebinding / TOCTOU | High | DNS precheck + per-hop re-validation | Medium — Workers `fetch()` cannot pin connections; a strict egress proxy (v2) is required for more |
| Redirect SSRF | High | Manual redirects, every hop re-canonicalized + re-validated | Low |
| Parser differential | High | Single WHATWG `URL` parser; canonical host is the only validation input | Low |
| HTML parser DoS | Medium | 20,000-element cap, streaming caps, per-hop/total timeouts | Low |
| Oversized / gzip bomb | High | Compressed (advisory) + decompressed (exact) streaming caps | Low |
| Prompt injection | High | UNTRUSTED boundaries, Markdown metacharacter escaping, boundary-marker defanging, no auto-execution of page instructions | Medium (documented) — a persuasive page can still influence a model; damage requires a separate single-use token |
| Destructive form action | High | POST disabled by default; single-use HMAC-bound tokens; password/file/payment/destructive deny categories enforced even with a token | Low |
| Cross-origin POST | High | Deny by default, enforced at act time regardless of token validity | Low |
| Snapshot tampering/guessing | Medium | Random UUID ids, HMAC-bound snapshot tokens, TTL | Low |
| Cross-user snapshot access | High | `owner_hash` filter on every read; tokens bound to owner; never distinguish missing/expired/foreign | Low |
| Credential leakage | High | No header forwarding, no cookie jar, no secrets in logs; API keys stored and compared as hashes | Low |
| Rate-limit bypass | Medium | Per-principal/IP/host windows + global concurrency | Medium — per-isolate approximate state (see README Open decisions) |

## SSRF guarantee

`none`. Edge Reader's SSRF protection is defense-in-depth, never "SSRF-proof". Complete pinning requires a separate egress proxy (v2, strict mode).

## Robots is not permission

`robots.txt` handling follows RFC 9309 as a crawler politeness control. It is **not legal permission and not access authorization** (RFC 9309 §1). Unavailable robots files (`4xx`) allow access; `5xx`/timeout fail closed unless the deployment opts into `fail_open_on_unreachable`.

## Reporting

Report vulnerabilities privately to the repository owner. Do not open public issues for security reports.
