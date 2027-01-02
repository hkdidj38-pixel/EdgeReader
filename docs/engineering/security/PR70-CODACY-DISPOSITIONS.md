# PR 70 Codacy disposition

Reviewed PR #70 head `afa2eec603db4658117b1125a976b7dfa61d338d`. The Codacy
check reported 28 new issues: 8 critical and 20 warnings. The remediation below
addresses each issue by code change or by a validated trust boundary. No
repository-wide exclusion and no blanket suppression was added
(`.codacy.yaml` stays `exclude_paths: []`).

## Critical findings

| Location | Finding | Resolution |
| --- | --- | --- |
| `apify/src/browser-hosted.ts:49` (2 issues) | Dynamic regular expression built from a variable field name | Replaced with two fixed expressions. Only `VmRSS` and `VmHWM` are accepted, and the field is a literal union. |
| `tests/performance/browser-performance.test.ts:33,34` | Non-literal file path in `writeFileSync` / `chmodSync` | Test fixture only. `fakeBinary` now rejects any name outside `/^[a-z0-9-]+\.cjs$/`; the directory comes from `mkdtempSync(tmpdir())`. |
| `tests/security/phase-b-containment-compromise.test.ts:36,37` | Non-literal file path in `writeFileSync` / `chmodSync` | Same validation, plus the joined path must keep the same parent directory. |
| `tests/security/phase-b-lifecycle-cleanup.test.ts:18,19` | Non-literal file path in `writeFileSync` / `chmodSync` | Same validation, plus the joined path must keep the same parent directory. |

## Warnings

| Location | Finding | Resolution |
| --- | --- | --- |
| `apify/src/browser-hosted.ts:49` | Dynamic regular expression | Fixed expressions as above. |
| `apify/src/browser-hosted.ts:66,104` | Non-literal `/proc/<pid>` reads | `procPidFile` accepts only decimal PID directory names from `readdirSync("/proc")` and joins fixed `stat` / `status` names. Trust boundary: `/proc` enumeration only. |
| `apify/src/browser-hosted.ts:187` | Non-literal cgroup limit file read | `isSafeCgroupDir` accepts only absolute paths without `..` or NUL. Paths come from `parseCgroupMounts` and `parseOwnCgroup` (kernel mountinfo and cgroup membership). Limit filename is a literal union (`memory.max` or `memory.limit_in_bytes`). |
| `apify/src/browser-hosted.ts:401-406` | Unnecessary optional chains and void-returning callbacks | `child` is assigned before the listeners; optional chains removed. Listeners use named `onFailure` / `onData` handlers. |
| `apify/src/browser-cgroup.ts:44` | Non-literal `realpathSync` path | Launcher candidates are fixed absolute literals, never env or request input. `resolveTrustedBinary` now also rejects relative and traversal paths. |
| `apify/src/browser-cgroup.ts:237-240` | Non-literal `cgroup.subtree_control` path | `cgroupControl` validates the canonical absolute directory before joining a fixed control filename. The directory must be a real cgroup v2 path under `/sys/fs/cgroup`. |
| `apify/src/browser-cgroup.ts:262,268` | Non-literal `pids.max` path | Same validated helper. The attempt directory is a locally generated UUID plus sequence number under the verified root. |
| `apify/browser/src/main.rs:1675` | `unsafe` `prctl` FFI call | Intentional Linux syscall. Added a `SAFETY` comment: `PR_SET_NO_NEW_PRIVS` takes one unsigned long argument, reads/writes no memory, sets an irreversible flag and its return value and errno are checked. |

## Validation added

Regression tests now cover the cgroup v1/v2 mount and hierarchy detection with
fixed inputs: mountinfo escapes, mount-root mapping, ancestor ordering,
smallest-limit selection and traversal rejection
(`apify/tests/browser-hosted.test.ts`).

The analyzer may still report validated dynamic path operations. The trust
boundaries above are covered by tests and by this review; no finding was hidden
with a scanner suppression.
