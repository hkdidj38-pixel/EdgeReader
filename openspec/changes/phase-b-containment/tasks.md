# Tasks: Phase B — Independent Browser Containment and Compromise Tolerance

## Workstream 1: OS-level browser containment (`phase-b/os-containment`)
- [ ] Add seccomp profile for browser bridge (minimum syscall whitelist)
- [ ] Add Linux capability minimization (drop all, add none)
- [ ] Add no-new-privileges flag before execve
- [ ] Add process namespace isolation (CLONE_NEWPID)
- [ ] Add PID limits via cgroup v2 PidsMax
- [ ] Add file descriptor limits via RLIMIT_NOFILE
- [ ] Verify minimal environment inheritance (PATH only)
- [ ] Add apify/tests/browser-os-containment.test.ts
- [ ] Verify via CI (Rust + container lanes require sudo/capabilities)

## Workstream 2: Independent network egress enforcement (`phase-b/network-egress`)
- [ ] Add OS-level network namespace for bridge
- [ ] Add iptables/nftables egress rules (CI-only, requires CAP_NET_ADMIN)
- [ ] Configure proxy as sole gateway from bridge namespace
- [ ] Add apify/tests/browser-network-egress.test.ts
- [ ] Verify direct socket to private IP is dropped at OS level
- [ ] Verify via CI (container lane requires privileged execution)

## Workstream 3: Browser subprocess lifecycle and cleanup (`phase-b/lifecycle-cleanup`)
- [ ] Add deterministic shutdown (SIGTERM then SIGKILL with bounded wait)
- [ ] Add FD leakage detection (/proc/<pid>/fd monitoring)
- [ ] Add zombie process reaping verification
- [ ] Add crash cleanup under hostile IPC messages
- [ ] Add apify/tests/browser-lifecycle.test.ts
- [ ] Verify via CI (cgroup lane requires sudo/cgroup v2)

## Workstream 4: Adversarial regression testing (`phase-b/adversarial-regression`)
- [ ] Add malicious IPC message tests (oversized, malformed JSON, deep nesting)
- [ ] Add cross-session leakage tests (100 sequential attempts)
- [ ] Add snapshot token replay prevention tests
- [ ] Add unauthorized action prevention tests (POST forms disabled)
- [ ] Add process termination failure recovery tests
- [ ] Add tests/security/containment-compromise.test.ts
- [ ] Add tests/security/cross-session-leakage.test.ts
- [ ] Verify locally (Node.js tests, no special privileges)

## Workstream 5: Reproducible performance profiling (`phase-b/performance-profiling`)
- [ ] Create scripts/browser-performance.mjs benchmark script
- [ ] Create scripts/compare-performance.mjs baseline comparison
- [ ] Measure cold-start, warm-start, p50/p95/p99 latency
- [ ] Measure peak RSS, CPU consumption
- [ ] Measure binary size, container image size
- [ ] Measure throughput, timeout frequency, orphan count
- [ ] Compare against Gate 0 baseline (PR #50 head)
- [ ] Verify no security control is weakened

## Cross-cutting
- [ ] OpenSpec validation: `npx --yes @fission-ai/openspec@2.4.1 validate phase-b-containment --type change --strict --no-interactive`
- [ ] Root lint: `npm run lint` (0 errors)
- [ ] Root typecheck: `npm run typecheck` (0 errors)
- [ ] Apify typecheck: `npm --prefix apify run typecheck` (0 errors)
- [ ] Root tests: `npm test` (all pass)
- [ ] Security tests: `npm run test:security` (all pass)
- [ ] Open draft PRs for each workstream branch targeting main

## Verification Evidence (PR #60)
- **Verified Verify baseline (`415d299e5b6113ba385cdf2b8e6c1a70aa8d158c`):** runs `53134472799` (push) and `53134475781` (PR) — Rust `29/29`, Apify `160/160` (`0` skipped), real-browser security `26/26` (`0` skipped), root `427 passed / 3 skipped`, security `173 passed / 3 skipped`, static and hybrid container checks passing.
- **Bridge binary SHA-256 (CI, `415d299e5b6113ba385cdf2b8e6c1a70aa8d158c`):** `7de5255a15fcecaefc3aa46b5790e90a67219ecdc7e1e8edcb1f00ab15b980ba`.
- **Supply-chain remediation:** `CVE-2026-162250` (`GHSA-8862-65x6-997w`) and `CVE-2026-162251` (`GHSA-25qv-j4h4-x525`) resolved by upgrading transitive `ws` (`apify@4.0.0`, range `^8.23.1`) from `8.23.2` to `8.23.4` in `apify/package-lock.json` and `docs/engineering/experiments/package-lock.json` (independent draft PR #67 reconciled into PR #60). Zero vulnerability exceptions added.
- **Remaining unimplemented controls:** seccomp BPF filtering, `CLONE_NEWNET` network namespace isolation, Landlock/chroot filesystem isolation, and hosted Apify cgroup v2 delegation verification. Do not claim complete OS sandbox qualification.
