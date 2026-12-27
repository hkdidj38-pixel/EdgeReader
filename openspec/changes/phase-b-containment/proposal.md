# Proposal: Phase B — Independent Browser Containment and Compromise Tolerance

## Why

EdgeReader treats the browser subprocess as potentially compromised. Gate 1 established application-level network mediation (the bridge proxy resolves/classifies/dials IPs, enforces budgets, and pins destinations), but application-level controls alone are insufficient if the browser subprocess escapes the mediated path. Phase B adds independent operating-system containment so that even a compromised browser cannot:

- Access unauthorized networks (bypass the mediated proxy)
- Read inherited secrets or environment variables
- Access host resources or other users' sessions
- Spawn unbounded processes or consume unbounded resources

## What Changes

Five independent workstreams, each on a dedicated branch with OpenSpec requirements, measurable acceptance criteria, and reproducible CI evidence:

### Workstream 1: OS-level browser containment (`phase-b/os-containment`)
- Seccomp profile restricting syscalls to the minimum needed by the bridge
- Linux capability minimization (drop all capabilities, add none back)
- `no-new-privileges` flag on the browser subprocess
- Read-only rootfs compatibility verification
- Process namespace isolation (new PID namespace)
- PID limits and file descriptor limits
- Minimal environment variable inheritance (PATH only, verified)

### Workstream 2: Independent network egress enforcement (`phase-b/network-egress`)
- OS-level network namespace or equivalent egress isolation
- iptables/nftables rules preventing direct socket creation outside the mediated proxy
- Verification that a compromised browser cannot bypass the proxy to reach private IPs
- Connection-time IP pinning enforced at the OS level, not just the app level

### Workstream 3: Browser subprocess lifecycle and cleanup (`phase-b/lifecycle-cleanup`)
- Deterministic browser shutdown and memory reclamation
- Orphan process prevention across all termination paths (success, timeout, cancellation, crash)
- File descriptor leakage detection
- Zombie process reaping verification
- Process-group termination enforcement
- Crash cleanup under hostile IPC messages

### Workstream 4: Adversarial regression testing (`phase-b/adversarial-regression`)
- Containment compromise scenarios (malicious IPC, browser crash under attack)
- Cross-session leakage tests
- Snapshot token replay prevention
- Unauthorized action attempts from compromised browser
- Process termination failure recovery

### Workstream 5: Reproducible performance profiling (`phase-b/performance-profiling`)
- Cold-start and warm-start latency measurements
- p50/p95/p99 rendering latency
- Peak RSS, CPU consumption
- Binary size and container image size
- Throughput, timeout frequency, orphan process count
- Before/after comparison against the reproducible baseline

## Capabilities

### New Capabilities
- `phase-b-containment`: Independent OS-level browser containment and compromise tolerance

## Out of Scope
- Chromium, Playwright, Puppeteer (prohibited by architecture)
- Cloudflare Workers, Wrangler, D1 (prohibited by architecture)
- Forking OxiBrowser without explicit authorization (prohibited)
- Unrelated major dependency upgrades (prohibited)
- Enabling unrestricted browser execution (prohibited)
- Deploying, publishing, or consuming paid resources without authorization

## Impact

- `apify/src/browser-adapter.ts` — spawn flags, seccomp, capabilities, namespaces
- `apify/src/browser-cgroup.ts` — PID limits, FD limits, namespace verification
- `apify/Dockerfile`, `apify/Dockerfile.hybrid` — container security context
- New test files under `apify/tests/` for each workstream
- `openspec/changes/phase-b-containment/` — requirements and design specs

No TypeScript static-path changes. No Rust vendor changes (OxiBrowser revision pinned).

## Test Seam
Production passes real seccomp/capability/namespace flags. Tests can inject mock containment for deterministic verification without requiring privileged execution.
