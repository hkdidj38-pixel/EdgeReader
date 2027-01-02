# Security policy

Report suspected vulnerabilities privately using the repository's [security advisory page](https://github.com/hkdidj38-pixel/EdgeReader/security/advisories). Redact API keys, tokens, secrets and page contents from reports.

## Boundaries

The Node HTTP transport resolves and classifies addresses and connects to a validated address. The shared URL policy, per-hop redirect validation, robots enforcement, timeouts, response size limits and parser bounds are independent defenses; none is a guarantee that untrusted URLs are risk-free. Only the server-created transport is trusted in production. `EGRESS_MODE=allowlist` is currently rejected because no allowlist implementation exists.

The server checks the application's API keys, and snapshots are bound to an owner, expiry and HMAC-signed reference. POST actions are disabled by default. When enabled, an authorization token is bound to its snapshot, action, target, fields and principal, and consumed atomically by local SQLite. Startup clears old authorization tokens. The database and rate limiter are local to one process; they do not provide distributed guarantees. Snapshot survival across container replacement is not guaranteed. See [BOUNDARIES.md](BOUNDARIES.md).

Static HTML can contain prompt injection. EdgeReader strips unsafe markup and labels page content as untrusted, but cannot remove every malicious instruction. Consumers must treat all page data and metadata as untrusted. Robots rules are not access authorization or legal permission.

The default static image excludes the browser. The optional hybrid profile
requires an explicit host allowlist and, by default, verified cgroup v2
containment. The explicit experimental `EDGEREADER_BROWSER_ISOLATION=hosted-container`
profile needs no cgroup delegation but has no per-attempt memory isolation: the
Actor container memory limit is the only hard boundary, its RSS monitor is
best-effort, a browser OOM may terminate the entire Actor, descendants that
leave the process group (for example through `setsid`) are not confined, and
it is not equivalent to strict containment. The profile is never selected
automatically.
Arbitrary destinations and RSS-only execution remain disabled. The bridge
checks requests before TLS and the proxy validates addresses when it connects.
The proxy cannot inspect HTTPS tunnel contents. See [BOUNDARIES.md](BOUNDARIES.md)
for the limits and hosted validation requirements. A teardown failure disables
further browser attempts in that process. Local SQLite is the only snapshot
store and has the single-instance limits above.

## Threats and controls

| Threat | Controls | Remaining limitation |
|---|---|---|
| Internal network access and DNS rebinding | URL and address classification, connection-time IP pinning, destination revalidation | Security depends on the configured transport; no SSRF-proof guarantee |
| Redirects and robots bypass | Manual bounded redirects, policy checks per hop, robots enforcement | Upstream behavior and reachable content remain untrusted |
| Oversized or malformed input | Request and response byte limits, deadlines, parser element and depth caps | Limits reduce resource exhaustion; they cannot eliminate it |
| Prompt injection | Content sanitization, untrusted-content boundaries and no automatic action | Persuasive instructions can remain in webpage text |
| Unauthorized form submission | POST disabled by default, HMAC-bound single-use tokens, sensitive and cross-origin form restrictions | Single-instance token protection; consumers must decide when to authorize |
| Snapshot disclosure or tampering | Owner checks, expiry and HMAC-signed references | Local state may disappear on container replacement |
| Rate-limit evasion | Per-key, per-IP, per-host and concurrency controls; client headers are not trusted as IP identity | Process-local enforcement; proxy traffic may share an anonymous bucket |
| Credential leakage | No forwarding of caller credentials upstream; secret and token redaction | Operators remain responsible for secret management |
| Selector-engine stack exhaustion (dependency) | Authenticated-only extraction; selector count \u226420 and length \u22641000 enforced before query, per-selector errors caught (`INVALID_SELECTOR`/`SELECTOR_TOO_LONG`); regression fixtures pin deeply-nested selectors at/over the cap | `css-what`/`css-select` chain (via cheerio 1.x) carries moderate npm advisories (raw-delimiter re-emission, nested-selector stack exhaustion in the parser/serializer). Empirically at the 1000-char cap the parser completes; beyond cap it throws a catchable `RangeError` and the boundary pre-blocks it. Fixes currently require major version changes to cheerio/the Apify SDK, which are not applied as downgrades; re-assess on upstream releases. The Apify SDK's bundled crawlee/cheerio chain is not invoked on our selector path (our extractor uses the root cheerio). |
