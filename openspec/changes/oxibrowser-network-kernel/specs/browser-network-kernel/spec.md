# Browser network kernel (Gate 2 / K-01 follow-up)

## ADDED Requirements

### Requirement: Connection-time address enforcement is the single pinned boundary

Every supported browser HTTP(S) connection SHALL be resolved once, classified by
the shared EdgeReader address table, and dialed only at a validated address. In
pinned mode, an empty answer, a failed resolution, or any blocked address in the
answer set SHALL deny the connection before dialing. A mixed safe/unsafe answer
SHALL be denied as a whole, not partially dialed. The proxy SHALL use the same
path for CONNECT tunnels and plain-HTTP absolute-form requests.

#### Scenario: DNS rebinding between connections

- **WHEN** a hostname resolves to a public address on one connection and to a
  blocked address on a later connection
- **THEN** the later connection is denied before dialing the blocked address and
  the fixture observes zero connections at that address

#### Scenario: Mixed public/private answer

- **WHEN** one resolution returns both a public and a blocked address
- **THEN** the destination is denied and no address from that answer is dialed

#### Scenario: Plain-HTTP path parity

- **WHEN** a plain-HTTP absolute-form request and a CONNECT request use the same
  hostname and answer sequence
- **THEN** both use the same resolve/classify/dial-IP decision and both deny a
  rebound blocked answer

### Requirement: No upstream pooling or tunnel reuse for a new destination

The proxy SHALL NOT cache or pool upstream TCP connections or tunnels. Each new
destination requires a new CONNECT and a new resolve/classify/dial decision. An
existing CONNECT tunnel remains bound to its validated destination and cannot be
repurposed by the proxy to a new destination. Shared per-attempt budgets still
cover tunnel bytes and repeated requests.

#### Scenario: New destination after an existing tunnel

- **WHEN** a tunnel to an allowlisted destination is open and a new connection
  requests a different destination whose DNS answer is blocked
- **THEN** the new connection is denied and the blocked destination is not dialed

### Requirement: TLS verification remains end-to-end

The proxy SHALL NOT terminate, intercept, or weaken TLS. HTTPS continues through a
CONNECT tunnel with browser-verified credentials for the original hostname, and
`accept_invalid_certs` remains false. A self-signed or mismatched certificate SHALL
be rejected even when the destination is allowlisted.

#### Scenario: Self-signed HTTPS

- **WHEN** an allowlisted HTTPS origin presents a self-signed certificate
- **THEN** the attempt fails and is not reported as a successful render

### Requirement: Gate 1 budgets and unsupported paths are preserved

The shared per-attempt request/redirect/concurrency/encoded/decoded/deadline budget
and the proxy connection/tunnel caps SHALL remain in force across CONNECT and plain
HTTP. WebSocket, workers/service workers, module/dynamic imports, and non-HTTP(S)
top-level schemes SHALL remain disabled or local-only without a new network path.
The static-first path SHALL remain unchanged and must not spawn the browser.

#### Scenario: Budget exhaustion through a tunnel

- **WHEN** a CONNECT tunnel or plain-HTTP stream exceeds the shared encoded/decoded
  or deadline budget
- **THEN** the attempt terminates deterministically and is classified as a
  resource/policy failure, not a successful render

#### Scenario: Unsupported networking API

- **WHEN** page code attempts WebSocket, worker, service worker, or dynamic module
  networking
- **THEN** no native connection is made and the capability remains unavailable

### Requirement: Test-only DNS seam does not change production policy

The DNS answer seam SHALL be used only by tests; production SHALL pass `None` and
use the system resolver. The seam SHALL NOT bypass address classification, pinning,
dialing, denial, budgets, or TLS verification, and SHALL NOT be exposed through the
Node request protocol or operator configuration.

#### Scenario: Production resolution

- **WHEN** the bridge runs without the test seam
- **THEN** it resolves through the system resolver once per connection and applies
  the same pinned classification and dial-IP behavior