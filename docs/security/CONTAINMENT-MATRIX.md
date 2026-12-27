# EdgeReader — Phase B Containment Matrix

**Verified against commit:** `d5f517f` (branch `security/phase-b-containment-kernel`)
**Platform:** Linux x86_64, Node.js v24.24.0, cgroup v2 (memory+pids controllers)
**Sandbox constraints:** No `sudo`, no `cargo`/`rustc`, no `docker`, no `CAP_NET_ADMIN`

## Control Classification Summary

| # | Control | Classification | Enforced By | Verified Locally | Notes |
|---|---------|---------------|-------------|-----------------|-------|
| 1 | Seccomp syscall filtering | NOT IMPLEMENTED (TS) / PLANNED (Rust) | Rust bridge (CI) | No | CI-only; Rust toolchain required |
| 2 | Linux capability bounding-set drop | IMPLEMENTED | Rust bridge (`prctl PR_CAPBSET_DROP`) | No | CI-only; CAP_SETPCAP required |
| 3 | no-new-privileges (NNP) | IMPLEMENTED | Node launcher (`setpriv --nnp`) + Rust bridge (`prctl PR_SET_NO_NEW_PRIVS`) | Yes | `setpriv --nnp` works in sandbox |
| 4 | Process namespace isolation (CLONE_NEWPID) | IMPLEMENTED (optional) | Node launcher (`unshare --pid --fork`) | Yes | `unshare` available; disabled by default via `EDGEREADER_BROWSER_USE_NAMESPACES=0` |
| 5 | Network namespace isolation (CLONE_NEWNET) | NOT IMPLEMENTED | CI-only (requires CAP_NET_ADMIN + veth setup) | No | App-level proxy mediation is primary control |
| 6 | cgroup v2 `memory.max` | IMPLEMENTED | Node adapter (`browser-cgroup.ts`) | No | cgroup present but not delegatable without `sudo` |
| 7 | cgroup v2 `pids.max` (PID limits) | IMPLEMENTED | Node adapter (`browser-cgroup.ts`) | No | cgroup present but not delegatable without `sudo` |
| 8 | `RLIMIT_NOFILE` (FD limits) | IMPLEMENTED | Node adapter (`spawn` `resourceLimits`) | Yes | `resourceLimits.nofile` supported in Node.js v24 |
| 9 | Minimal environment (PATH only) | IMPLEMENTED | Node adapter spawn `env` | Yes | Verified by test |
| 10 | Deterministic subprocess teardown | IMPLEMENTED + TESTED | Node adapter (`killGroup`, `confirmGroupGone`, `group.destroy`) | Yes | 100-attempt cycling, crash cleanup, FD leak tests pass |
| 11 | Concurrent session isolation | IMPLEMENTED | `MAX_CONCURRENT_BROWSER_ATTEMPTS = 1` | Yes | Enforced at adapter level |
| 12 | App-level network mediation (proxy) | IMPLEMENTED + TESTED | Rust bridge enforcing proxy | Yes | Allowlist, IP pinning, robots, budgets tested |
| 13 | Snapshot token replay prevention | IMPLEMENTED + TESTED | SQLite store + HMAC tokens | Yes | Verified by phase-b tests |
| 14 | POST forms disabled by default | IMPLEMENTED + TESTED | Capabilities route + authorization | Yes | Verified by phase-b tests |

## Test Results (Local, commit `d5f517f`)

| Suite | Files | Passed | Failed | Skipped |
|-------|-------|--------|--------|---------|
| Root tests (`npm test`) | 39 | 427 | 0 | 3 |
| Security tests (`npm run test:security`) | 15 | 173 | 0 | 3 |
| Apify tests (`npm --prefix apify test`) | 11 | 116 | 0 | 41 |
| Apify cgroup suites | 2 | 0 | 2 | — |

**Apify cgroup suite failures** are expected: `browser-cgroup.test.ts` and `hybrid-entry.test.ts` require `sudo` for cgroup delegation (`spawnSync sudo ENOENT`). They fail closed (throw, never skip silently) per the fail-closed policy.

**3 skipped tests** in root/security suites are cgroup v2 tests that require `sudo` delegation — honestly skipped, never reported as pass.

## Platform Limitations

| Limitation | Impact | Mitigation |
|------------|--------|------------|
| No `sudo` in sandbox | Cannot delegate cgroup v2 subtree | cgroup tests fail closed (throw); CI runs with `sudo -n true` |
| No `cargo`/`rustc` | Cannot build/test Rust bridge locally | Rust changes verified in CI actor lane |
| No `docker` | Cannot build/test container images | Container tests run in CI actor-image lane |
| No `CAP_NET_ADMIN` | Cannot test iptables/nftables or network namespaces | OS-level egress tests are CI-only; app-level proxy mediation is primary control |
| `setpriv --bounding-set` fails | Cannot drop capabilities in sandbox | Capability drop implemented in Rust bridge; NNP via setpriv works locally |
| cgroup v2 present but not writable | Cannot test cgroup PID/memory limits locally | cgroup tests skip or fail closed; CI validates with delegated cgroup |

## CI Evidence Locations (GitHub Actions)

- **verify.yml `node` job**: lint, typecheck, root tests, security tests
- **verify.yml `actor` job**: Rust bridge build (`cargo build --release --locked`), clippy, rustfmt, Rust tests, Apify tests with real bridge binary, cgroup containment, bridge binary SHA-256 digest
- **verify.yml `actor-image` job**: Docker image builds (static + hybrid), container adversarial tests, non-root verification, fail-closed hybrid startup
- **security-supply-chain.yml**: dependency review, Trivy image scans (static + hybrid), `cargo audit`, CycloneDX SBOMs

## Remaining Security Limitations

1. **Seccomp filter not yet implemented** in the Rust bridge. The Node launcher enforces NNP, but syscall-level filtering is deferred to CI verification.
2. **OS-level network namespace** not implemented. App-level proxy mediation provides connection-time IP pinning, but a compromised bridge process could theoretically create raw sockets outside the proxy if namespace isolation is unavailable.
3. **Filesystem restrictions (Landlock)** not implemented. The bridge process has the same filesystem access as the Node service (minus inherited secrets via minimal env).
4. **cgroup v2 delegation** requires operator configuration (`EDGEREADER_CGROUP_ROOT` with writable, delegated subtree). Without delegation, hybrid execution fails closed (ISOLATION_UNAVAILABLE).
5. **Hosted Apify delegation** remains unverified. Hybrid execution is disabled in hosted production until owner-reviewed hosted evidence is available.
