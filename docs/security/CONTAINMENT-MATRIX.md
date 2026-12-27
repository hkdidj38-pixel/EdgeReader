# EdgeReader — Phase B Containment Matrix

**Verified against commit:** `11eb241` (branch `security/phase-b-containment-kernel`)
**Draft PR:** #60
**Platform:** Linux x86_64, Node.js v24.24.0, cgroup v2 (memory+pids controllers)
**Sandbox constraints:** No `sudo`, no `cargo`/`rustc`, no `docker`, no `CAP_NET_ADMIN`, `unshare --pid` fails with EPERM

## Control Classification Summary

| # | Control | Classification | Enforced By | Verified Locally | Notes |
|---|---------|---------------|-------------|-----------------|-------|
| 1 | Seccomp syscall filtering | **NOT IMPLEMENTED** | — | No | Deferred to CI (Rust toolchain required). Node launcher enforces NNP via setpriv --nnp. Tracked as CI-only requirement. |
| 2 | Linux capability bounding-set drop | IMPLEMENTED (launcher) / VERIFIED (bridge) | Node launcher (`setpriv --bounding-set none` when `EDGEREADER_BROWSER_ENFORCE_CAPS=1`) + Rust bridge (`prctl PR_CAPBSET_READ` verification) | Partially | Capability restrictions established at launcher boundary when env var set; bridge verifies CapBnd == 0. Locally unverifiable (no CAP_SETPCAP in sandbox). CI enforces via env var. |
| 3 | no-new-privileges (NNP) | IMPLEMENTED | Node launcher (`setpriv --nnp`) + Rust bridge (`prctl PR_SET_NO_NEW_PRIVS`) | Yes | `setpriv --nnp` works in sandbox. Re-asserted by Rust bridge at startup. |
| 4 | Process namespace isolation (CLONE_NEWPID) | IMPLEMENTED (opt-in) | Node launcher (`unshare --pid --fork`) | No | `unshare` binary exists but `unshare --pid` fails with EPERM in this sandbox. Opt-in via `EDGEREADER_BROWSER_USE_NAMESPACES=1`. Default: false. |
| 5 | Network namespace isolation (CLONE_NEWNET) | **NOT IMPLEMENTED** | — | No | App-level proxy mediation (connection-time IP pinning) is the primary network control. Independent network namespace deferred to CI (requires CAP_NET_ADMIN + veth setup). |
| 6 | Filesystem isolation (Landlock/chroot) | **NOT IMPLEMENTED** | — | No | No Landlock rules or chroot applied. Minimal environment (PATH only) prevents secret inheritance but does not restrict filesystem access. |
| 7 | cgroup v2 `memory.max` | IMPLEMENTED | Node adapter (`browser-cgroup.ts`) | No | cgroup present but not delegatable without `sudo`. Fail closed: ISOLATION_UNAVAILABLE if delegation unavailable. |
| 8 | cgroup v2 `pids.max` (PID limits) | IMPLEMENTED | Node adapter (`browser-cgroup.ts`) | No | cgroup present but not delegatable without `sudo`. |
| 9 | `RLIMIT_NOFILE` (FD limits) | IMPLEMENTED | Node launcher (`prlimit --nofile=<max>:<max>` wrapper chain + `setpriv --nnp`) | Yes | Enforced via prlimit command before setpriv→node execve chain, inherited by browser process. |
| 10 | Minimal environment (PATH only) | IMPLEMENTED | Node adapter spawn `env` | Yes | Verified by test: only PATH present, no secrets. |
| 11 | Deterministic subprocess teardown | IMPLEMENTED + TESTED | Node adapter (`killGroup`, `confirmGroupGone`, `group.destroy`) | Yes | 100-attempt cycling, crash cleanup, FD leak tests pass. |
| 12 | Concurrent session isolation | IMPLEMENTED | `MAX_CONCURRENT_BROWSER_ATTEMPTS = 1` | Yes | Enforced at adapter level. |
| 13 | App-level network mediation (proxy) | IMPLEMENTED + TESTED | Rust bridge enforcing proxy | Yes | Allowlist, IP pinning, robots, budgets tested. DNS rebinding protection (PR #53). |
| 14 | Snapshot token replay prevention | IMPLEMENTED + TESTED | SQLite store + HMAC tokens | Yes | Verified by phase-b tests. |
| 15 | POST forms disabled by default | IMPLEMENTED + TESTED | Capabilities route + authorization | Yes | Verified by phase-b tests. |

## Test Results (Local, commit `e59ba17`)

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
| No `cargo`/`rustc` | Cannot build/test Rust bridge locally | Rust changes verified in CI actor lane (`cargo fmt --check`, `cargo clippy --locked --all-targets -D warnings`, `cargo build --release --locked`, `cargo test --release --locked`) |
| No `docker` | Cannot build/test container images | Container tests run in CI actor-image lane |
| No `CAP_NET_ADMIN` | Cannot test iptables/nftables or network namespaces | OS-level egress tests are CI-only; app-level proxy mediation is primary control |
| `unshare --pid` fails (EPERM) | Namespace isolation unavailable by default | Namespace isolation is opt-in (`EDGEREADER_BROWSER_USE_NAMESPACES=1`); default off. If opt-in and unshare fails, spawn returns null → ISOLATION_UNAVAILABLE (fail closed) |
| cgroup v2 present but not writable | Cannot test cgroup PID/memory limits locally | cgroup tests skip or fail closed; CI validates with delegated cgroup |
| `setpriv --bounding-set` fails (EPERM) | Cannot clear capability bounding set locally | Capability verification in Rust bridge via prctl PR_CAPBSET_READ; launcher applies `--bounding-set none` when `EDGEREADER_BROWSER_ENFORCE_CAPS=1` (CI). Locally, enforcement is off by default; bridge would fail if CapBnd non-empty. |
| No `CAP_SETPCAP` in sandbox | Cannot modify capability bounding set | `EDGEREADER_BROWSER_ENFORCE_CAPS=1` required for CI enforcement; without it, only NNP + RLIMIT_NOFILE applied locally |

## CI Evidence Locations (GitHub Actions)

- **verify.yml `node` job**: lint, typecheck, root tests, security tests
- **verify.yml `actor` job**: Rust bridge build (`cargo build --release --locked`), clippy (`-D warnings`), rustfmt, Rust tests, Apify tests with real bridge binary, cgroup containment, bridge binary SHA-256 digest
- **verify.yml `actor-image` job**: Docker image builds (static + hybrid), container adversarial tests, non-root verification, fail-closed hybrid startup
- **security-supply-chain.yml**: dependency review (fail on high), Trivy image scans (static + hybrid), `cargo audit`, CycloneDX SBOMs

## Remaining Security Limitations

1. **Seccomp filter NOT IMPLEMENTED** in the Rust bridge. The Node launcher enforces NNP, but syscall-level filtering is deferred to CI verification. Until seccomp is implemented and verified, this control is classified NOT IMPLEMENTED.

2. **OS-level network namespace NOT IMPLEMENTED**. App-level proxy mediation provides connection-time IP pinning, but a compromised bridge process could theoretically create raw sockets outside the proxy if namespace isolation is unavailable. Network namespace remains NOT IMPLEMENTED until actual enforcement exists.

3. **Filesystem restrictions (Landlock/chroot) NOT IMPLEMENTED**. The bridge process has the same filesystem access as the Node service (minus inherited secrets via minimal env). No filesystem confinement is applied.

4. **cgroup v2 delegation** requires operator configuration (`EDGEREADER_CGROUP_ROOT` with writable, delegated subtree). Without delegation, hybrid execution fails closed (ISOLATION_UNAVAILABLE). No RSS-only fallback exists.

5. **Hosted Apify delegation** remains unverified. Hybrid execution is disabled in hosted production until owner-reviewed hosted evidence is available.

## Fail-Closed Policy

If any mandatory isolation facility is unavailable:
- cgroup delegation unavailable → ISOLATION_UNAVAILABLE, hybrid disabled
- setpriv unavailable → ISOLATION_UNAVAILABLE, hybrid disabled
- Rust bridge hardening failure → bridge exits with code 1
- Namespace isolation opt-in failure → ISOLATION_UNAVAILABLE, hybrid disabled

No silent downgrade to weaker boundaries. No RSS-only fallback.
