# Runtime and security boundaries

## Static profile

The default image runs Node.js 24 in an Apify Actor. Batch mode processes URLs
sequentially. Server mode exposes REST and MCP. The default image excludes the
browser binary and hybrid entrypoint. Static input rejects hybrid mode.

## Optional hybrid profile

The explicit hybrid image uses the same static path first. A successful
LOW_CONFIDENCE result can trigger one browser attempt for an explicitly
allowlisted host. Unrestricted destinations remain disabled. The bridge checks
requests before TLS, applies the shared robots rules, and denies unknown
origins. The proxy resolves and validates addresses at connection time. HTTPS
CONNECT does not expose encrypted traffic to the proxy. Keep the bridge
request-policy checks in place.

The operator must configure a writable, delegated cgroup v2 subtree with the
memory controller, swap control, OOM group control and cgroup.kill. The Node
service must be able to create and remove child cgroups and migrate the
launcher from its source cgroup. The launcher enters the cgroup before it
executes the browser. Existing memory charges do not migrate with a process.
The adapter verifies limits and waits for teardown. A cleanup failure disables
further attempts in that process. No RSS-only fallback is available.

Hosted Apify delegation and isolation remain unverified. Hybrid startup fails
when the containment probe fails. Do not enable the hybrid gate in hosted
production until the owner has reviewed hosted evidence.

## Server state

The server checks the application API key in addition to any platform
authentication. Snapshots live in local SQLite and are bound to an owner and
expiry. They may be lost when the container is replaced. Use one server
instance for an action sequence. SQLite and rate limits do not provide
cross-instance guarantees.

POST forms are disabled by default. If an operator enables them, the server
checks and atomically consumes a single-use HMAC-bound authorization token.
Startup clears existing authorization tokens.

URL checks, address validation, redirect checks, robots rules and resource
limits reduce risk. Page content remains untrusted. Robots permission does not
grant legal authorization. Hosted authentication, standby behavior and
publication require separate validation. No billing integration is enabled.
