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
further attempts in that process. No RSS-only fallback is available; the only
alternative to strict isolation is the explicit experimental profile below.

Hosted Apify delegation and isolation remain unverified. Hybrid startup fails
when the containment probe fails. Do not enable the hybrid gate in hosted
production until the owner has reviewed hosted evidence.

### Experimental hosted-container isolation

`EDGEREADER_BROWSER_ISOLATION=hosted-container` selects an experimental
profile for hosts that grant no writable cgroup v2 delegation, such as Apify
hosted containers. It is selected only by that exact value. The default stays
strict `cgroup`, an unknown value disables the gate, and a cgroup configuration
that cannot be established fails closed. The profile is never downgraded
automatically, and it is not equivalent to strict containment.

Memory protection in this profile is container-level, not per attempt. There
is no `memory.max`, `pids.max` or `cgroup.kill`; the outer Actor container
memory limit is the only hard boundary. The profile has no independent kernel
isolation: no cgroup limits, network namespace, seccomp filter or filesystem
rules beyond the inherited launcher hardening and the bridge request policy. The bridge runs in a detached process
group with the same no-new-privileges, capability and file-descriptor
hardening as strict mode. It keeps the robots snapshot, the explicit
destination allowlist, the standard-port rule, the aggregate network, DOM and
serialization budgets, one attempt at a time and absolute deadlines. Teardown
is bounded and confirmed before the slot is released; a cleanup that cannot be
confirmed disables further attempts in that process. Startup requires an outer
memory limit of at least 512 MiB and passes a launcher rehearsal. It never
writes a cgroup control file.

The outer limit is detected read-only from the container's cgroup. When
detection cannot see a limit, the operator declares it with
`EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB`. A declaration is an operator
assertion, not a kernel-verified limit: startup telemetry reports it as
`declared`, never as detected, and when both exist the smaller value applies.

The optional RSS/VmHWM monitor (`EDGEREADER_BROWSER_RSS_MONITOR_MIB`) is
best-effort. It samples the process group every 50 ms, bounds gradual growth to
a few percent above the threshold and cannot bound a burst allocation. A
browser that exhausts memory is handled by the container's kernel OOM killer,
which may terminate the Node service or the entire Actor. A process group does
not confine descendants that call `setsid`; only strict cgroup containment
reaches them. Size the Actor memory before use: the measured recommendation is
512 MiB with the monitor at 128 MiB, and 256 MiB is not recommended for this
profile (`docs/engineering/HOSTED-CONTAINER-MEMORY.md`).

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
