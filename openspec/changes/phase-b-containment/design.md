# Design: Phase B — Independent Browser Containment and Compromise Tolerance

## Workstream 1: OS-level browser containment (`phase-b/os-containment`)

### Security invariant
A compromised browser subprocess must not be able to execute privileged operations, access host resources, or escalate privileges beyond the minimal sandbox.

### Design
- **Seccomp profile**: A BPF-based seccomp filter allowing only the syscalls required by the Rust OxiBrowser bridge (read, write, exit, exit_group, rt_sigreturn, clock_nanosleep, etc.). All other syscalls return EPERM or kill the process.
- **Capability minimization**: `capsh --drop=all` equivalent via `prctl(PR_CAPBSET_DROP)` and `seccomp`; the bridge runs with no Linux capabilities.
- **no-new-privileges**: Set via `prctl(PR_SET_NO_NEW_PRIVS, 1)` before execve, preventing setuid/setgid privilege escalation.
- **Process namespace isolation**: New PID namespace (`CLONE_NEWPID`) so the bridge sees itself as PID 1 and cannot signal host processes.
- **PID limits**: `PidsMax` in cgroup v2 to bound process creation.
- **File descriptor limits**: `RLIMIT_NOFILE` to bound open file descriptors.
- **Minimal environment**: Only PATH is inherited; no `HOME`, `USER`, `API_KEYS`, `SERVER_SECRET`, or other secrets.

### Files owned
- `apify/src/browser-adapter.ts` — spawn flags, seccomp, capabilities, no-new-privileges, namespace setup
- `apify/src/browser-cgroup.ts` — PID limits, FD limits, namespace verification helpers
- `apify/tests/browser-os-containment.test.ts` — new test suite

### Acceptance criteria
- Seccomp profile compiles and loads without errors
- Bridge process has zero Linux capabilities
- `no_new_privs` is set (checked via /proc/self/status)
- Bridge runs in its own PID namespace
- No process can exceed `PidsMax`
- FD count stays below `RLIMIT_NOFILE`
- Environment contains only PATH (no secrets)

## Workstream 2: Independent network egress enforcement (`phase-b/network-egress`)

### Security invariant
A compromised browser subprocess must not be able to create a network connection that bypasses the mediated proxy. All outbound traffic must pass through connection-time IP pinning.

### Design
- **Network namespace**: The bridge runs in its own network namespace with a veth pair to the host namespace.
- **iptables/nftables egress rules**: In the host namespace, rules drop any outbound packet not destined for the proxy's loopback address or explicitly authorized destinations.
- **Proxy as sole gateway**: The bridge's default route points to the mediated proxy; no direct external routes exist.
- **Verification**: A hostile test fixture attempts to connect to private IPs (10.0.0.0/8, 127.0.0.1, 169.254.0.0/16) directly; the OS must drop the packets.

### Files owned
- `apify/src/browser-adapter.ts` — network namespace setup, egress rule installation
- `apify/scripts/setup-egress.sh` — iptables/nftables rule script (CI-only, requires CAP_NET_ADMIN)
- `apify/tests/browser-network-egress.test.ts` — new test suite

### Acceptance criteria
- Bridge cannot create a raw socket to a private IP outside the proxy
- All outbound connections from the bridge namespace pass through the proxy
- iptables/nftables rules are installed and verifiable
- Connection-time IP pinning is enforced at the OS level

## Workstream 3: Browser subprocess lifecycle and cleanup (`phase-b/lifecycle-cleanup`)

### Security invariant
Browser subprocess lifecycle is deterministic: every attempt terminates cleanly, no orphan processes remain, no file descriptors leak, and crash cleanup always succeeds.

### Design
- **Deterministic shutdown**: SIGTERM then SIGKILL with bounded wait; cgroup.kill as backstop
- **Memory reclamation**: cgroup memory.max enforcement verified; RSS monitored
- **Orphan prevention**: All descendant processes killed via cgroup.kill and process-group kill
- **FD leakage**: /proc/<pid>/fd monitored before and after each attempt
- **Zombie reaping**: Parent reaps all children; no zombies accumulate
- **Crash cleanup**: Hostile IPC messages that crash the bridge still trigger full teardown

### Files owned
- `apify/tests/browser-lifecycle.test.ts` — new test suite (or extend existing)
- `apify/src/browser-adapter.ts` — FD tracking, zombie reaping, enhanced kill logic

### Acceptance criteria
- Zero orphan processes after every termination path
- Zero file descriptor leakage across sequential attempts
- No zombie processes accumulate
- Crash under hostile IPC still completes teardown
- Memory reclaimed (cgroup memory.current returns to baseline)

## Workstream 4: Adversarial regression testing (`phase-b/adversarial-regression`)

### Security invariant
Containment compromise attempts are detected and blocked; the system never silently degrades to a weaker boundary.

### Design
- **Malicious IPC messages**: Oversized stdin, malformed JSON, nested objects, cycle-inducing payloads
- **Browser crash under attack**: Bridge receives payloads designed to crash Rust parser/serializer
- **Process termination failure**: Simulated SIGKILL-resistant processes; verify cgroup.kill backstop
- **Cross-session leakage**: Sequential attempts must not share memory, FDs, or state
- **Snapshot token replay**: Used tokens must be rejected; replay detected and blocked
- **Unauthorized actions**: Compromised browser attempts POST forms or outbound connections

### Files owned
- `tests/security/containment-compromise.test.ts` — new test suite
- `tests/security/cross-session-leakage.test.ts` — new test suite

### Acceptance criteria
- Malicious IPC messages never cause silent fail-open
- Browser crash under attack still triggers teardown (TEARDOWN_FAILED if cleanup fails)
- Zero cross-session data leakage
- Snapshot token replay returns SNAPSHOT_NOT_FOUND or INVALID_TOKEN
- Unauthorized actions from browser are denied (POLICY_DENIED)

## Workstream 5: Reproducible performance profiling (`phase-b/performance-profiling`)

### Security invariant
Performance measurements are reproducible and do not weaken any security control.

### Design
- **Benchmark script**: `scripts/browser-performance.mjs` measures cold/warm start, p50/p95/p99 latency, RSS, CPU, binary size, image size, throughput, timeout frequency, orphan count
- **Baseline comparison**: Results compared against the Gate 0 baseline (PR #50 head)
- **No security degradation**: Benchmarks run with all security controls enabled

### Files owned
- `scripts/browser-performance.mjs` — new benchmark script
- `scripts/compare-performance.mjs` — comparison against baseline

### Acceptance criteria
- Cold-start latency measured and documented
- p50/p95/p99 rendering latency measured and documented
- Peak RSS below 256 MiB (cgroup memory.max)
- Binary size and container image size documented
- Zero orphan processes after benchmarks
- No security control weakened for performance
