# Design: OxiBrowser network kernel

## Scope and authoritative boundary

The bridge (`apify/browser/src/main.rs`) is a one-shot process per navigation. It
validates the request (`validate_request`, line 133), constructs an enforcing HTTP
proxy (`run`, proxy policy at line 1355; listener at `start_proxy_with`, line 1146),
and configures the vendored OxiBrowser client with that proxy and a pre-dispatch
request policy (`BrowserConfig`, lines 1371-1382). The proxy is the connection-time
egress boundary. The vendored client's pre-dispatch hook and redirect policy are
additional layers, not the sole boundary.

Production pinned mode is selected by the Node adapter when the cgroup isolation is
active (`apify/src/browser-adapter.ts:238`); the bridge receives
`enforce_pinned: Some(true)` and sets `enable_ssrf_filter: pinned` and
`accept_invalid_certs: false` (lines 1371-1375). The proxy allowlist and ports are
request-controlled only for the operator-supplied host list; the production port
set is fixed to `[80, 443]` (line 1355). Fixture tests may use explicit ephemeral
ports and `pinned: false`; that mode is not production.

## Connection-time resolution algorithm

`resolve_and_pin_with` (line 735) is the single resolver used by both proxy paths:

1. Reject IPv6 zone identifiers (`%`).
2. Require the hostname to be in the proxy allowlist and, in pinned mode, the
   destination port to be allowed.
3. Resolve once: an IP literal, the test seam, or production `lookup_host`
   (deduplicated). The test seam is an `Arc<dyn Fn(&str, u16) -> Vec<IpAddr> +
   Send + Sync>` (`DestinationResolver`, line 730); production always passes `None`.
4. Reject an empty answer.
5. In pinned mode, reject the entire destination if ANY answer is blocked. This is
   deliberately conservative: a mixed public/private answer is never partially
   dialed.
6. Dial the first validated address as a `SocketAddr` (no second DNS lookup).

`resolve_proxy_destination_with` (line 776) adds the remaining attempt deadline and
shares the same budget. Both CONNECT (line 971) and plain-HTTP absolute-form (line
1055) now call it with the proxy resolver. The production wrapper `start_proxy`
(line 1176) passes `None`; `start_proxy_with` (line 1146) exists for tests and passes
the seam per connection.

The proxy opens a new upstream TCP connection for each CONNECT and each plain HTTP
request; it does not cache or pool upstream connections or tunnels. A CONNECT tunnel
is a blind byte pipe to the validated destination for that connection; it cannot be
redirected to a new destination by the proxy. A new destination requires a new
CONNECT and a new resolve/classify/dial decision. This is the connection-reuse
property: per-connection resolution plus no upstream pool. Gate 1's shared
per-attempt budget still accounts for tunnel bytes and repeated requests.

## Threat model and dispositions

- **DNS rebinding:** a hostname answers publicly on one connection and privately on
  the next. The new connection re-resolves and, in pinned mode, rejects the private
  answer before dialing. Covered by `resolver_sequence_blocks_rebound_private_answer`
  (line 1838) and `proxy_rebind_second_connection_is_blocked_without_dialing`
  (line 1884). The no-upstream-pooling property is covered by
  `proxy_plain_http_uses_separate_upstreams_per_destination` (line 2118): two
  destinations each produce one origin accept, so a cross-destination pool would
  be a missing accept.
- **Mixed public/private answer:** pinned mode rejects the whole destination rather
  than choosing a public address. Covered by the same resolver-sequence test.
- **Plain-HTTP absolute-form:** the same resolver/classify/dial-IP path is used; a
  rebinding answer on a new proxy connection is denied. Covered by
  `proxy_plain_http_rebind_second_request_is_blocked_without_dialing` (line 1974).
- **Redirects:** the vendored redirect hook validates each hop before follow
  (`vendor/oxibrowser-core/src/network/client.rs:301-321`), and the proxy re-resolves
  and re-classifies each new connection. A redirect cannot inherit a prior tunnel
  or pool entry.
- **TLS:** the proxy does not terminate TLS; CONNECT tunnels bytes and the browser
  verifies the original hostname with `accept_invalid_certs: false`. Self-signed
  fixtures are rejected by the real-binary suite
  (`apify/tests/browser-security.test.ts` TLS scenario). No MITM or trust-store
  weakening is introduced.
- **Credentials/methods/robots:** the pre-dispatch policy and proxy header stripping
  remain unchanged; this change does not alter them.
- **Unsupported paths:** WebSocket, workers/service workers, module/dynamic imports,
  and non-HTTP(S) top-level schemes remain blocked/disabled. No new network path is
  added.
- **Budget exhaustion:** the shared attempt budget and proxy tunnel/forward caps
  remain; the resolver is deadline-bounded by `resolve_proxy_destination_with`.

## Test-only seam and its limits

The seam changes only how DNS answers are obtained in tests; it does not change the
classifier, pin, dial, deny, budget, or TLS behavior. Production passes `None` and
uses `lookup_host`. The tests mock DNS answers, not the security decision: the
resolver returns addresses, and the production classification/pinning/dial code
decides. A separate real-loopback test (`proxy_denies_loopback_in_pinned_tier_without_dialing`,
line 1788) exercises literal loopback denial with zero dials through the real proxy
handler. The seam is not exposed to the Node protocol or operator configuration.

## Verification and residuals

Local sandbox: no cargo/rustc/rustfmt, no Docker/Podman, no sudo/cgroup delegation.
Root Node lint/typecheck/build and the root Vitest suite pass (355/355, zero skips);
the Apify suite has 116 passes and 41 skips, with two cgroup-preflight suites failing
because `sudo` is unavailable and cgroup v2 delegation is absent — environmental,
not code failures. Rust fmt/Clippy/build/test, real-binary browser-security 26/26
zero-skip, image scans, and a tested-binary digest are not run locally and remain
CI-authoritative. Trusted local HTTPS is not implemented; it would require a vendored
trust-store expansion and owner approval. `raw_client` is test-only in the vendored
client (no production caller); a future production caller would bypass the wrapper
and must be rejected by review/CI. OS/hosted egress remains Gate 8 and is not
claimed here.