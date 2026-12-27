# Browser network containment

## ADDED Requirements

### Requirement: Every browser-originated network request is mediated before TLS

Every supported HTTP(S) request issued by navigation, redirect, subresource, script, stylesheet, image, font, frame, dynamic import, Fetch, or XMLHttpRequest SHALL be evaluated by one mandatory policy before connection/TLS dispatch. A mechanism whose enforcement path cannot be demonstrated SHALL be disabled. WebSockets SHALL remain disabled until equivalent enforcement is verified.

#### Scenario: Allowed HTTPS request

- **WHEN** an allowlisted page issues an allowed GET to a policy-permitted HTTPS resource
- **THEN** the request policy validates the canonical URL, method, port, headers, destination and applicable robots decision before TLS, and the TLS peer is verified for the original hostname

#### Scenario: Non-navigation request bypass attempt

- **WHEN** script, frame, redirect, worker, or other browser mechanism attempts an unmediated connection
- **THEN** the connection is denied and a fixture observes zero packets/connections at the destination

### Requirement: Canonical destination and pinned DNS policy is fail closed

The browser SHALL accept only canonical HTTP(S) URLs without userinfo; enforce configured host and scheme/port policy; reject loopback, private, link-local, reserved, metadata, and otherwise blocked addresses; resolve a destination once per connection; validate every returned address; dial only a validated pinned address; and revalidate every redirect hop. Ambiguous, malformed, empty, failed, or mixed-safe/unsafe DNS answers SHALL be denied.

#### Scenario: DNS rebinding or mixed answer

- **WHEN** a host resolves to a public address and a blocked address, or its answer changes between policy check and connect
- **THEN** no blocked/unvalidated address is dialed and the request is denied

#### Scenario: Redirect to a blocked destination

- **WHEN** any navigation, resource, or script request redirects to a non-allowlisted host, disallowed port, malformed URL, private address, or unsupported scheme
- **THEN** that hop is denied before its network connection and the attempt is not reported as a successful render

### Requirement: Browser methods, credentials, robots, and cross-origin behavior are bounded

Browser requests SHALL use approved methods (initially GET/HEAD), contain no service or caller credentials, and obey the shared robots policy for each applicable origin/path. Unknown or cross-origin destinations require explicit host authorization. Unavailable or invalid policy SHALL fail closed. WebSocket remains disabled until equivalent containment is proven.

#### Scenario: Script attempts state-changing request or credential injection

- **WHEN** page code issues POST/PUT/DELETE or supplies Cookie, Authorization, Proxy-Authorization, or userinfo
- **THEN** no request containing those credentials or side effects reaches the destination

#### Scenario: Robots snapshot unavailable or origin missing

- **WHEN** policy data is unavailable, malformed, oversized, stale beyond the documented validity, or lacks an origin/path required by the attempt
- **THEN** the affected browser attempt is denied without a fallback that bypasses policy

### Requirement: Aggregate network budgets are enforced

The supervisor SHALL enforce hard per-attempt limits for request count, cumulative transmitted and received bytes, per-request/response size, redirects, connection count, and absolute duration. Counters SHALL cover encrypted tunnel payloads and all supported request mechanisms, not only proxy connections. Exceeding any limit SHALL terminate the attempt deterministically and classify it as a resource/policy failure.

#### Scenario: Request storm or aggregate transfer overrun

- **WHEN** many small requests exceed the total request budget or individually small responses exceed the aggregate byte budget
- **THEN** the attempt stops at the first exceeded budget and cannot continue by opening new connections or reusing a tunnel

### Requirement: OS egress containment is independent of browser logic

The hosted dynamic worker SHALL have an independent network boundary that prevents destinations denied by policy even if application logic or the browser bridge is bypassed. If that boundary cannot be verified in the target host, unrestricted or public-destination dynamic execution SHALL remain disabled.

#### Scenario: Hosted egress boundary absent

- **WHEN** deployment qualification cannot prove the OS/platform network boundary for the browser worker
- **THEN** dynamic production availability remains off and the static path remains usable
