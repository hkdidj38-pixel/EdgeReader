# PR 70 Codacy disposition

Original review target: PR #70 head `afa2eec603db4658117b1125a976b7dfa61d338d`.
Codacy reported **28 new issues**: 8 critical and 20 warnings.

Final verification target: the merge-gate head of PR #70. Codacy result:
**"Your pull request is up to standards!"** — 0 new issues. No path exclusion
was added (`.codacy.yaml` stays `exclude_paths: []`); there is no blanket
suppression. Where a dynamic path is inherent, the trust boundary is validated
in code and the exact call has a line-scoped annotation with the reason. The 6
test-fixture findings also have the ESLint security annotation and the Semgrep
annotation on the same call.

## Critical findings (8)

| # | Original location | Finding | Evidence-backed disposition |
| --- | --- | --- | --- |
| 1 | `apify/src/browser-hosted.ts:49` | Dynamic regular expression from a variable field name | Fixed in code: two fixed expressions for `VmRSS` and `VmHWM`; field is a literal union. |
| 2 | `apify/src/browser-hosted.ts:49` | Same dynamic regular expression (second issue) | Same fixed-expression change. |
| 3 | `tests/performance/browser-performance.test.ts:33` | Non-literal path in `writeFileSync` | Test-only fixture. `name` must match `/^[a-z0-9-]+\.cjs$/`; directory is `mkdtempSync(tmpdir())`. Line-scoped annotations with reason. |
| 4 | `tests/performance/browser-performance.test.ts:34` | Non-literal path in `chmodSync` | Same validated fixture path and annotations. |
| 5 | `tests/security/phase-b-containment-compromise.test.ts:36` | Non-literal path in `writeFileSync` | Same validation, plus the joined path must keep the same parent directory. |
| 6 | `tests/security/phase-b-containment-compromise.test.ts:37` | Non-literal path in `chmodSync` | Same validated fixture path and annotations. |
| 7 | `tests/security/phase-b-lifecycle-cleanup.test.ts:18` | Non-literal path in `writeFileSync` | Same validation, plus the joined path must keep the same parent directory. |
| 8 | `tests/security/phase-b-lifecycle-cleanup.test.ts:19` | Non-literal path in `chmodSync` | Same validated fixture path and annotations. |

## Warning findings (20)

| # | Original location | Finding | Evidence-backed disposition |
| --- | --- | --- | --- |
| 9 | `apify/src/browser-hosted.ts:49` | Dynamic regular expression | Fixed expressions as in rows 1-2. |
| 10 | `apify/src/browser-hosted.ts:66` | Non-literal `/proc/<pid>/stat` read | `procPidFile` accepts only decimal PID directories from `readdirSync("/proc")` and joins fixed `stat`/`status` names. Trust boundary documented and annotated on the exact call. |
| 11 | `apify/src/browser-hosted.ts:104` | Non-literal `/proc/<pid>/stat` and `/status` reads | Same numeric-PID validation and annotation. |
| 12 | `apify/src/browser-hosted.ts:187` | Non-literal cgroup limit-file read | `isSafeCgroupDir` accepts only absolute paths without `..` or NUL. Paths come from `parseCgroupMounts` and `parseOwnCgroup` (kernel mountinfo and cgroup membership); filename is a literal union. |
| 13-20 | `apify/src/browser-hosted.ts:401-406` | Unnecessary optional chains and void-returning callbacks (8 issues) | `child` is assigned before listener registration; optional chains removed. Listeners use named `onFailure`/`onData` handlers. |
| 21 | `apify/browser/src/main.rs:1675` | `unsafe` `prctl` FFI call | Intentional Linux syscall. `SAFETY` comment records the invariants: one unsigned long argument, no memory access, irreversible flag, return value and errno checked. Line-scoped annotation with reason. |
| 22 | `apify/src/browser-cgroup.ts:44` | Non-literal `realpathSync` path | Launcher candidates are fixed absolute literals, never env or request input. `resolveTrustedBinary` rejects relative and traversal paths; exact call annotated. |
| 23-26 | `apify/src/browser-cgroup.ts:237-240` | Non-literal `cgroup.subtree_control` read/write (4 issues) | `cgroupControl` validates the canonical absolute directory inside the cgroup v2 mount before joining a fixed control filename; exact calls annotated. |
| 27 | `apify/src/browser-cgroup.ts:262` | Non-literal `pids.max` write path | Same validated helper. The attempt directory is a locally generated UUID plus sequence number under the verified root. |
| 28 | `apify/src/browser-cgroup.ts:268` | Non-literal `pids.max` read-back path | Same validated helper. |

## Evidence chain

- Run 1 (head `afa2eec`): 28 new issues (8 critical, 20 warnings).
- Run 2 (head `587e318`): 6 new issues — 24 findings closed; the 6 remaining
  were test-fixture path findings.
- Run 3 (head `c8bab38`): 0 new issues — Codacy check success.
- Final merge-gate head: Codacy check success again.

## Validation added

- Cgroup v1/v2 mount and hierarchy regression tests with fixed inputs:
  mountinfo escapes, mount-root mapping, ancestor ordering, smallest-limit
  selection and traversal rejection (`apify/tests/browser-hosted.test.ts`).
- Production bridge hosted startup test verifies `/proc/<pid>/exe` identifies
  the built bridge file (link target and device/inode) before sampling
  `/proc/<pid>/status` and `/proc/<pid>/limits`: five capability masks zero,
  `NoNewPrivs=1`, `RLIMIT_NOFILE 256/256`
  (`apify/tests/browser-hosted-bridge.test.ts`).
