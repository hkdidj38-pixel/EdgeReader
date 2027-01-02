# EdgeReader — Phase B Containment Matrix

**Verified against commit:** `415d299e5b6113ba385cdf2b8e6c1a70aa8d158c` (branch `security/phase-b-containment-kernel`) + targeted `ws@8.23.4` fix (PR #67). PR #70 adds the experimental hosted-container profile; its evidence is recorded in the Verify workflow annotations on the PR #70 remediation head (exact SHA in the final report and CI notices).
**Draft PR:** #70 (supersedes #60; independent `ws` fix PR: #67)
**Platform:** Linux x86_64, Node.js 24 (CI & container images; local devbox Node v22.23.5), Rust 1.96.0 (CI; local devbox 1.100.0), cgroup v2 (`memory` + `pids` controllers)
**Sandbox constraints (no-privilege baseline):** Hosted Apify cgroup v2 delegation remains unverified; seccomp BPF, `CLONE_NEWNET`, and Landlock/chroot remain unimplemented.

## Control Classification Summary

| # | Control | Classification | Enforced By | Verified Locally | Notes |
|---|---------|---------------|-------------|-----------------|-------|
| 1 | Seccomp syscall filtering | **NOT IMPLEMENTED** | — | No | Deferred (Rust BPF `sock_fprog` not yet built/verified). Node launcher enforces NNP via `setpriv --nnp`. |
| 2 | Linux capability minimization | IMPLEMENTED (launcher) / VERIFIED (bridge) | Node launcher (`setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all` when `EDGEREADER_BROWSER_ENFORCE_CAPS=1` and caps non-zero) + Rust bridge (`/proc/self/status` hex checks for `CapInh`/`CapPrm`/`CapEff`/`CapAmb`/`CapBnd`) | Yes (under cap-dropped runner / `--cap-drop=ALL`) | Bridge fails closed if any of the five capability sets is non-zero. `CapBnd` is the kernel's authoritative bounding-set bitmask. Unprivileged containers must be launched with `--cap-drop=ALL` or via a privileged launcher dropping capabilities before execve. |
| 3 | no-new-privileges (NNP) | IMPLEMENTED | Node launcher (`setpriv --nnp`) + Rust bridge (`prctl PR_SET_NO_NEW_PRIVS`) | Yes | Re-asserted by Rust bridge at startup; verified `NoNewPrivs: 1` on live Rust process. |
| 4 | Process namespace isolation (CLONE_NEWPID) | IMPLEMENTED (opt-in) | Node launcher (`unshare --pid --fork`) | No | Non-busybox `unshare` installed in `runtime-hybrid`. Opt-in via `EDGEREADER_BROWSER_USE_NAMESPACES=1`. Default: `false`. |
| 5 | Network namespace isolation (CLONE_NEWNET) | **NOT IMPLEMENTED** | — | No | App-level proxy mediation (connection-time IP pinning) is the primary network control. Independent network namespace not yet implemented. |
| 6 | Filesystem isolation (Landlock/chroot) | **NOT IMPLEMENTED** | — | No | No Landlock rules or chroot applied. Minimal environment (`PATH` only) prevents secret inheritance but does not restrict filesystem access. |
| 7 | cgroup v2 `memory.max` | IMPLEMENTED + TESTED | Node adapter (`browser-cgroup.ts`) | Yes (with delegated cgroup) | Verified `memory.max`, `memory.swap.max=0`, `memory.oom.group=1`, and OOM teardown in CI and locally. Fail closed: `ISOLATION_UNAVAILABLE` if unavailable. |
| 8 | cgroup v2 `pids.max` (PID limits) | IMPLEMENTED + TESTED | Node adapter (`browser-cgroup.ts`) | Yes (with delegated cgroup) | Enabled alongside `memory` in `scripts/prepare-test-cgroup.sh`; verified in CI and locally. |
| 9 | `RLIMIT_NOFILE` (FD limits) | IMPLEMENTED + TESTED | Node launcher (`prlimit --nofile=<max>:<max>`) | Yes | Verified `Max open files 256 256` on live Rust process and `192 192` in `browser-launch.test.ts`. |
| 10 | Minimal environment (PATH only) | IMPLEMENTED + TESTED | Node adapter spawn `env` | Yes | Verified by test: only `PATH` present, no secrets. |
| 11 | Deterministic subprocess teardown | IMPLEMENTED + TESTED | Node adapter (`finish()`, `killGroup`, `confirmGroupGone`, `group.destroy`) | Yes | Single cleanup path covers spawn failure/null, cancellation, timeout, crash, OOM, and normal exit. |
| 12 | Concurrent session isolation | IMPLEMENTED + TESTED | `MAX_CONCURRENT_BROWSER_ATTEMPTS = 1` | Yes | Enforced at adapter level. |
| 13 | App-level network mediation (proxy) | IMPLEMENTED + TESTED | Rust bridge enforcing proxy | Yes | Allowlist, IP pinning, robots snapshot, budgets, and WebSocket disable patch verified (26/26 in CI). |
| 14 | Snapshot token replay prevention | IMPLEMENTED + TESTED | SQLite store + HMAC tokens | Yes | Verified by phase-b tests. |
| 15 | POST forms disabled by default | IMPLEMENTED + TESTED | Capabilities route + authorization | Yes | Verified by phase-b tests and container server check. |

## Experimental hosted-container profile (PR #70)

Selected only by `EDGEREADER_BROWSER_ISOLATION=hosted-container`. It is never selected automatically and is not a fallback for strict cgroup isolation. It creates, writes and removes no cgroup file. Startup requires an outer container memory limit of at least 512 MiB (detected read-only from cgroup v1/v2 mountinfo and ancestors, or declared by the operator and labelled `declared`), and runs a hardened-launcher rehearsal. The bridge inherits no-new-privileges, capability and `RLIMIT_NOFILE` hardening and runs in a detached process group with bounded confirmed teardown and optional best-effort RSS/VmHWM observation. The strict network policy is unchanged.

| Control | Classification | Notes |
| --- | --- | --- |
| Five capability masks, NNP, FD limit | IMPLEMENTED + TESTED (CI) | Production bridge test reads `/proc/<pid>/status` and `/proc/<pid>/limits` under the hosted launcher: `CapInh`/`CapPrm`/`CapEff`/`CapAmb`/`CapBnd` = 0, `NoNewPrivs` = 1, `Max open files 256 256`. |
| Outer container limit detection | IMPLEMENTED + TESTED | Read-only cgroup v1/v2 mount mapping and ancestor walk with fixed-expression parsing and traversal rejection; regression tests cover both hierarchies. |
| Managed process-group teardown | IMPLEMENTED + TESTED | Success, timeout, cancellation, crash and cleanup failure paths verified. |
| Real Rust executable suite | REQUIRED 8/8, ZERO SKIPS | Hosted probe built with `--locked` and run in CI with `EDGEREADER_REQUIRE_HOSTED_PROBE=1`; report asserted by `scripts/assert-hosted-probe-results.mjs`. |
| Real hosted hybrid-image startup | REQUIRED (CI) | `actor-image` job starts the hybrid image as `hosted-container` under `--memory=512m` without cgroup delegation and confirms a dataset result. Strict startup without delegation still fails closed. |

### Documented limits of the hosted-container profile

- **Process-group escape:** descendants that call `setsid()` leave the process group and survive the group kill and RSS sampling. Only strict cgroup containment (`cgroup.kill`) reaches them.
- **Outer-container OOM:** there is no `memory.max`, `pids.max` or `cgroup.kill`. A memory-exhausting browser is handled by the container OOM killer, which may terminate the Node service or the entire Actor.
- **No independent kernel isolation:** no cgroup limits, network namespace, seccomp filter or filesystem rules; only inherited launcher hardening and the bridge request policy remain. It is not equivalent to strict containment.

## Test Results (Verified CI baseline on `415d299e5b6113ba385cdf2b8e6c1a70aa8d158c`)

| Suite | Files / Scope | Passed | Failed | Skipped | Source |
|-------|---------------|--------|--------|---------|--------|
| Root tests (`npm test`) | 39 | 427 | 0 | 3 | Verify `#53134475781` / `#53134472799` |
| Security tests (`npm run test:security`) | 15 | 173 | 0 | 3 | Verify `#53134475781` / `#53134472799` |
| Rust bridge tests (`cargo test --release --locked`) | unit + integration | 29 | 0 | 0 | Verify `#53134475781` / `#53134472799` |
| Apify tests (`npm --prefix apify test`) | 14 | 160 | 0 | 0 | Verify `#53134475781` / `#53134472799` |
| Real-binary `browser-security.test.ts` | 7 suites | 26 | 0 | 0 | Verify `#53134475781` / `#53134472799` |
| CodeQL Advanced | JS/TS | pass | 0 | 0 | PR #60 baseline |

- **CI bridge binary SHA-256 (`415d299e5b6113ba385cdf2b8e6c1a70aa8d158c`):** `7de5255a15fcecaefc3aa46b5790e90a67219ecdc7e1e8edcb1f00ab15b980ba`
- **Local GNU release bridge binary SHA-256:** `6fd33b97ff22ace557912cf8e631fda8642d1a2d26805e2d705c0ac7ebe3a1df`
- **Local timing-sensitive tests note:** 3 budget tests in `browser-security.test.ts` timed out/raced only on the slower local devbox CPU (`budget-encoded` and `budget-decoded` fetch 10 × 900 KB sequentially against `HARD_MAX_AGGREGATE_BYTES = 8 MiB`, taking `12,791 ms` / `12,719 ms` on CI vs `>15,000 ms` locally; `budget-retry` hit the 128 cap cleanly in standalone `nofile-256` diagnostic and once exited early at 126 due to the 250 ms `quiet_since` settle loop in `apify/browser/src/main.rs`). No budgets or assertions were weakened.

## Skipped Root Tests (Unprivileged Local Host)

The root suite reports **8 skipped entries** on the local unprivileged host (cgroup v1, `NoNewPrivs=1`, `CapBnd=0x00000000a80c05fb`, no `CAP_SETPCAP`). They cover 7 conditions: the two capability-drop entries are one unavailable facility plus its explicit BLOCKED marker.

| Skipped test | File | Classification | Reason |
|--------------|------|----------------|--------|
| `drops all capability sets when the runner can use setpriv` | `tests/security/phase-b-os-containment.test.ts` | Unavailable facility | Host lacks `CAP_SETPCAP`; `setpriv --bounding-set=-all` returns EPERM. CI runs this under a cap-dropped runner. |
| `BLOCKED: capability drop could not be verified here (...)` | `tests/security/phase-b-os-containment.test.ts` | Unavailable facility | Explicit BLOCKED marker for the same capability-drop condition; never reported as a pass. |
| `places the child in its attempt cgroup and enforces pids.max` | `tests/security/phase-b-os-containment.test.ts` | Unavailable facility | Host is cgroup v1; no delegated cgroup v2 subtree. |
| `creates and destroys a fresh group per attempt` | `tests/security/phase-b-containment-compromise.test.ts` | Unavailable facility | Same cgroup v2 delegation requirement. |
| `BLOCKED: seccomp BPF filter is not implemented in the Rust bridge` | `tests/security/phase-b-os-containment.test.ts` | Unimplemented control | Seccomp syscall filtering does not exist in the bridge. |
| `BLOCKED: network namespace isolation (CLONE_NEWNET) for the bridge is not implemented` | `tests/security/phase-b-network-egress.test.ts` | Unimplemented control | No network namespace is created for the bridge. |
| `BLOCKED: iptables/nftables egress filter for the bridge namespace is not implemented` | `tests/security/phase-b-network-egress.test.ts` | Unimplemented control | No OS-level egress filter is installed. |
| `BLOCKED: PID namespace isolation requires unprivileged userns and is not verified here` | `tests/security/phase-b-os-containment.test.ts` | Unverified opt-in facility | Launcher supports opt-in `unshare --pid --fork`, but unprivileged user namespaces are unavailable on this host; not verified as passing. |

## Supply-Chain Remediation (`Security supply chain` run `53134475791`)

- **Findings:** `CVE-2026-162250` (`GHSA-8862-65x6-997w`, HIGH) and `CVE-2026-162251` (`GHSA-25qv-j4h4-x525`, HIGH) in transitive `ws@8.23.2` (via `apify@4.0.0`, range `^8.23.1`) on both `static` and `hybrid` image scans.
- **Root cause:** `origin/main` was also affected in both `apify/package-lock.json` and `docs/engineering/experiments/package-lock.json` (root `package-lock.json` has no `ws` dependency).
- **Remediation:** Upgraded `ws` from `8.23.2` to `8.23.4` (no exceptions added; `security/vulnerability-exceptions.json` remains `[]`) via independent draft PR #67 (`security/bump-ws-8.23.4`) and reconciled into PR #60.

## Platform Limitations

| Limitation | Impact | Mitigation |
|------------|--------|------------|
| Unprivileged host runner without `CAP_SETPCAP` | Cannot drop non-zero `CapBnd` inside unprivileged child | CI runs `actor` tests under `sudo setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --reuid/--regid/--init-groups --nnp`, and container bridge tests run with `--cap-drop=ALL --security-opt no-new-privileges`. |
| `unshare --pid` requires privileges in restricted sandboxes | Namespace isolation unavailable by default | Namespace isolation is opt-in (`EDGEREADER_BROWSER_USE_NAMESPACES=1`); default off. If opt-in and unavailable, spawn returns `null` → `ISOLATION_UNAVAILABLE` (fail closed). |
| Hosted Apify cgroup v2 delegation | Unverified in hosted production | Strict hybrid execution stays disabled without delegated cgroup v2. The explicit experimental hosted-container profile is available for operator evaluation only; it is never selected automatically. |
| Process-group escape in hosted-container profile | Descendants that call `setsid()` are not confined or observed | Documented limitation in BOUNDARIES.md and SECURITY.md; only strict cgroup containment reaches them. |
| Outer-container OOM in hosted-container profile | Browser memory exhaustion can terminate the Node service or the Actor | Requires a 512 MiB Actor memory limit (256 MiB not recommended); optional best-effort RSS/VmHWM monitor at 128 MiB. |
| Missing independent kernel isolation in hosted-container profile | No cgroup limits, network namespace, seccomp filter or filesystem rules | Experimental profile only; strict cgroup profile remains the default and fails closed. |

## CI Evidence Locations (GitHub Actions)

- **verify.yml `node` job**: lint, typecheck, root tests, security tests
- **verify.yml `actor` job**: Rust bridge build (`cargo build --release --locked`), clippy (`-D warnings`), rustfmt, Rust tests, Apify tests with real bridge binary, cgroup containment (`memory` + `pids`), cap-dropped `setpriv`, bridge binary SHA-256 digest
- **verify.yml `actor-image` job**: Docker image builds (static + hybrid), non-busybox launcher facility check, fail-closed without `--cap-drop=ALL`, `POLICY_DENIED` with `--cap-drop=ALL --security-opt no-new-privileges`, container adversarial tests, non-root verification, static-only verification
- **security-supply-chain.yml**: dependency review (fail on high), Trivy image scans (static + hybrid), `cargo audit`, CycloneDX SBOMs

## Remaining Security Limitations

1. **Seccomp filter NOT IMPLEMENTED** in the Rust bridge. The Node launcher enforces NNP, but syscall-level filtering is deferred to CI verification. Until seccomp is implemented and verified, this control is classified NOT IMPLEMENTED.

2. **OS-level network namespace NOT IMPLEMENTED**. App-level proxy mediation provides connection-time IP pinning, but a compromised bridge process could theoretically create raw sockets outside the proxy if namespace isolation is unavailable. Network namespace remains NOT IMPLEMENTED until actual enforcement exists.

3. **Filesystem restrictions (Landlock/chroot) NOT IMPLEMENTED**. The bridge process has the same filesystem access as the Node service (minus inherited secrets via minimal env). No filesystem confinement is applied.

4. **cgroup v2 delegation** requires operator configuration (`EDGEREADER_CGROUP_ROOT` with writable, delegated subtree). Without delegation, strict hybrid execution fails closed (ISOLATION_UNAVAILABLE). No RSS-only fallback exists. The explicit experimental `hosted-container` profile is the only alternative and is never selected automatically.

5. **Hosted Apify delegation** remains unverified. Strict hybrid execution is disabled in hosted production until owner-reviewed hosted evidence is available. The experimental profile documents process-group escape, outer-container OOM and missing independent kernel isolation.

## Fail-Closed Policy

If any mandatory isolation facility is unavailable:
- cgroup delegation unavailable → ISOLATION_UNAVAILABLE, hybrid disabled
- setpriv unavailable → ISOLATION_UNAVAILABLE, hybrid disabled
- Rust bridge hardening failure → bridge exits with code 1
- Namespace isolation opt-in failure → ISOLATION_UNAVAILABLE, hybrid disabled

No silent downgrade to weaker boundaries. No RSS-only fallback. The experimental hosted-container profile requires the exact explicit operator selection and is not a fallback.
