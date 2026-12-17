# PR 49 security review

## Scope

Reviewed head `3977ea3b625df487e19aa1eed770732f33c62230`. The Codacy
pull-request response contained 22 added findings and 3 previously fixed
findings. The table records the original issue IDs and the disposition of each
added finding. The new scan must confirm the updated head. An analyzer can
continue to flag validated dynamic paths. Such findings require review.

## CodeQL

| Alert | Resolution | Verification |
| --- | --- | --- |
| 33, clear-text logging | The Actor entrypoints log fixed event names and failure classes. Exception messages and environment values are not logged. | CodeQL on the updated PR head |
| 31, incomplete sanitization | Inline and block code use a delimiter longer than any input backtick run. Link destinations and image labels are escaped. | Markdown delimiter and link regression tests, then CodeQL |

Stabilization scans reported medium alerts 44 and 45 for the shell launcher.
The launcher now uses a fixed Node program and `execve`, with a fixed search
path and an absolute executable path. It enters the cgroup before executing
the browser. Regression tests verify argument handling and the fixed path.

GitHub showed no high-severity alerts for PR 49 after stabilization.
Alerts 31 and 33 remained open on `main`, which this work does not modify.
The fixed Node launcher removes the shell invocation from the PR source.

## Codacy findings

| Original issue ID | Location at reviewed head | Resolution |
| --- | --- | --- |
| `7833979bc300ba0ff00d8539d541f994` | `apify/src/browser-cgroup.ts:104` | Create a unique child under the verified root. Write and read back fixed memory controls. |
| `20e0ab759f5f173b08c9ac9bf4b14a99` | `apify/src/server-lifecycle.ts:34` | Removed the unnecessary optional chain during fixed-message error reporting. |
| `ba2f19a2ded57c9bbf105c1d6acc6093` | `apify/src/main-hybrid.ts:38` | Check the caught value is an object before reading its code. |
| `20a81191a7affb33ad0d0c8641a0b32b` | `apify/src/browser-cgroup.ts:82` | Validate the existing root with realpath and statfs. Read back the fixed controller file. |
| `f6855a5bede39c76e7a460f5dd392fc1` | `apify/src/browser-cgroup.ts:106` | Create a unique child under the verified root. Write and read back fixed memory controls. |
| `ee517dc9e15adfbdd1097dee0f81a65d` | `apify/src/browser-fallback.ts:153` | HTML enters the bounded document parser. Output is structured data; the server never renders the HTML. Raw stored content remains untrusted. |
| `adc5425ccc381c569aa6f566606c68b8` | `apify/src/browser-cgroup.ts:161` | Write only the fixed cgroup.kill control in the owned child, then verify it is empty. |
| `66e1ebf7f87e118568e3e1afd99aa142` | `apify/src/browser-cgroup.ts:81` | Validate the existing root with realpath and statfs. Read back the fixed controller file. |
| `5eafb03bf66990f7ce3236d9884d93ec` | `apify/src/browser-cgroup.ts:140` | Removed post-spawn migration. The launcher enters the owned cgroup before executing the browser. |
| `350fcb2261f7322c0c66d1b51d3956fa` | `apify/src/browser-cgroup.ts:117` | Remove only the child created for this attempt after the kernel reports it empty. |
| `788ab79598ff19e0f25e1a675df29adc` | `apify/src/browser-cgroup.ts:111` | Create a unique child under the verified root. Write and read back fixed memory controls. |
| `1321cdb7cef841a7b36d4b87326b9de4` | `apify/src/hybrid-entry.ts:52` | The executable path is operator-controlled and checked at startup. It is never derived from URL or request input. |
| `67d61c6ce4c1b54286b5d218996b8a8e` | `apify/src/browser-cgroup.ts:225` | Removed the global stale-group sweep. Cleanup only touches the current attempt. |
| `c40eedebce95c34f561cd0e4aae43b90` | `apify/src/browser-cgroup.ts:233` | Removed the global stale-group sweep. Cleanup only touches the current attempt. |
| `88d03bd001f83486438dd732ac0b0d10` | `apify/src/browser-cgroup.ts:103` | Create a unique child under the verified root. Write and read back fixed memory controls. |
| `7751af897538208ea28e1aaf9beb5efc` | `apify/src/server-lifecycle.ts:62` | The SQLite directory comes from server configuration. It is not derived from request input. |
| `6f8ac1f96d859bbf45277433f83b3384` | `apify/src/browser-cgroup.ts:86` | Validate the existing root with realpath and statfs. Read back the fixed controller file. |
| `b972febbce20a2cf3e4ba71c25bfedb3` | `apify/src/browser-cgroup.ts:84` | Validate the existing root with realpath and statfs. Read back the fixed controller file. |
| `ea4f3317c4af5031a48c23e135f8b6bf` | `apify/src/browser-cgroup.ts:79` | Removed creation of an arbitrary root. The operator must prepare a canonical cgroup v2 directory. |
| `35553c316b110de839e8d0d5df522ad0` | `apify/src/browser-cgroup.ts:126` | Read membership from the owned child directory with a fixed suffix. |
| `4013ff17deddc1cb60ba20c7145c9c70` | `apify/src/server-lifecycle.ts:35` | Removed the unnecessary optional chain during fixed-message error reporting. |
| `db94f9aeb93adeaa6f0279a415cd2c45` | `apify/src/browser-cgroup.ts:150` | Read memory events from the verified, attempt-specific directory. |

## Limits of the review

The cgroup paths are dynamic because the kernel assigns a directory per
attempt. The root must resolve to a cgroup v2 mount. Child names are generated
locally. Control filenames are fixed. The test suite covers readback, isolation,
concurrent ownership and teardown failure. The scanner cannot infer all these
invariants from a filesystem call.

The HTML passed to the document processor is untrusted. Selector extraction
returns JSON text and a limited set of attributes. Consumers must escape these
values before rendering them in an HTML context. The stored content is not a
general-purpose HTML sanitizer.

The three historical Fixed findings covered directory creation in the old
entrypoint, HTML parsing in the old hybrid router and an optional chain in the
old entrypoint. The current server uses the configured SQLite directory, and
both browser and static content use the bounded parser.

## Follow-up Codacy review

The scan of `e4901fbe189c62f31ef875271f57b1dfb2ea1609` reported 35
issues. The code changes in the next commit corrected the void callbacks,
probe error handling and protocol validation. The scan of
`a0117eae457c4b9a49ef9a6b61bf7dedad3abe3f` then reported 23 security
findings. Three concerned error listeners with no error parameter. The
listeners now share a handler that classifies allocation failures and
preserves fixed error reporting.

The other 20 findings received individual, commented dispositions in Codacy.
No coding standard, file, security rule or status check was disabled. The
following table records the review of each issue. The scan of
`bc6054c1c67a73f99bcc9b49eee6acb7f7bb9868` reported zero issues.
GitHub's PR-filtered code scanning view reported zero open alerts.

| Issue ID | Disposition and reason |
| --- | --- |
| `7751af897538208ea28e1aaf9beb5efc` | Not exploitable. The SQLite directory comes from operator configuration, never a request. |
| `ee517dc9e15adfbdd1097dee0f81a65d` | False positive. The bounded document parser produces structured data. The service does not render the untrusted HTML. |
| `7833979bc300ba0ff00d8539d541f994` | Not exploitable. The fixed memory.max control belongs to the locally generated attempt directory. |
| `350fcb2261f7322c0c66d1b51d3956fa` | Not exploitable. Setup failure removes only the newly created attempt directory. |
| `8c3e33637f49a2b45f609b698351a770` | Not exploitable. The fixed subtree control is under the canonical cgroup root. |
| `788ab79598ff19e0f25e1a675df29adc` | Not exploitable. The fixed OOM-group control receives the constant 1. |
| `f6855a5bede39c76e7a460f5dd392fc1` | Not exploitable. The fixed swap control receives the constant 0. |
| `89c85a8ad9249501c278f74fd85499ec` | Not exploitable. OOM-group readback uses the fixed control in the owned directory. |
| `1eddf8fdbccd7a1d174d89f52087979` | Not exploitable. The subtree-control path is fixed under the verified root. |
| `adc5425ccc381c569aa6f566606c68b8` | Not exploitable. The fixed kill control is in the current attempt directory. |
| `9d4cab29bb39a492949555acbcba5232` | Not exploitable. The operator root must have the cgroup mount prefix, canonical path and cgroup v2 filesystem type. |
| `83398b9fe964ad3733c5b8859e49cc17` | Not exploitable. The fixed memory control is read back against the numeric limit. |
| `88d03bd001f83486438dd732ac0b0d10` | Not exploitable. The child name uses a locally generated UUID and sequence under the verified root. |
| `a4aa768836d1824bd225497f9e85c0d6` | Not exploitable. The fixed events control is read from the newly created directory. |
| `4c5dc55bfb65ee2142e536bab2c0a058` | Not exploitable. The fixed process control verifies the numeric child PID in the owned directory. |
| `db94f9aeb93adeaa6f0279a415cd2c45` | Not exploitable. The fixed memory events file detects OOM kills in the owned directory. |
| `a7900d9f35575249abe492eb3b5682e3` | Not exploitable. The /proc entry is locally enumerated and must contain only digits. |
| `3e3cbddfd29d70ce66e18b6889400248` | Not exploitable. Only the operator supplies the absolute executable path. |
| `9c20fb8639c1794301e8cd511da92522` | Not exploitable. The fixed events control confirms the owned directory is empty before removal. |
| `27751c87f3db194264ced12cc74406cd` | Not exploitable. The fixed swap control is read back against 0 in the owned directory. |
| `ee9bf1663daa59d7156ca3756bd12efb` | Fixed. The stdout error listener uses the shared error classifier. |
| `243f918019f1746797866d0392298b2e` | Fixed. The stdin error listener uses the shared error classifier. |
| `1bd9fcc6add345d7f55c9fbbf2e9c22f` | Fixed. The stderr error listener uses the shared error classifier. |

## Supply-chain evidence

The report-only static scan in [run 49965692609](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/49965692609) contained 22 HIGH findings and no CRITICAL findings. All 22 were for `tar` 7.5.22 under `usr/local/lib/node_modules/npm/node_modules/tar`. The runtime now removes the global npm installation after installing the locked application dependencies. The application starts with `node` directly. Both image profiles check that npm is absent. The new image scans must confirm the result.

The findings were `CVE-2026-140118`, `CVE-2026-140119`, `CVE-2026-140229`, `CVE-2026-140230`, `CVE-2026-140231`, `CVE-2026-140234`, `CVE-2026-140235`, `CVE-2026-140236`, `CVE-2026-140238`, `CVE-2026-140239`, `CVE-2026-140240`, `CVE-2026-140241`, `CVE-2026-140242`, `CVE-2026-140244`, `CVE-2026-140245`, `CVE-2026-140246`, `CVE-2026-140247`, `CVE-2026-140248`, `CVE-2026-140249`, `CVE-2026-140250`, `CVE-2026-140251`, and `CVE-2026-140252`. No image exceptions are approved.

The local locked Rust audit used cargo-audit 0.23.0 and found no vulnerabilities. It reported six unmaintained dependencies with no fixed upgrade in the advisory data. They are transitive dependencies of the experimental browser. Review upstream replacements before upgrading the lockfile. The audit warnings remain visible in CI. The static profile excludes the Rust browser.

The first hybrid scan in [run 49974461022](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/49974461022)
failed with 58 HIGH package findings across 20 unique advisories in the
Debian runtime. Five package findings had fixed versions. The hybrid image now
uses the same Alpine base as the static image and builds the bridge for musl
with a pinned Rust image. The [security workflow](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/49984815085)
verified both image scans. No Debian findings were exempted.

## Follow-up image and dependency findings

The static and hybrid Trivy reports each contain zero HIGH or CRITICAL
findings and six MEDIUM package entries. The image policy has no vulnerability
exceptions. The reports and CycloneDX SBOMs are attached to the security
workflow.

| Finding | Disposition |
| --- | --- |
| CVE-2026-38753 | Three Alpine package entries for BusyBox 1.38.0-r9. Trivy reports 1.38.0-r10 as fixed. The service does not invoke the BusyBox awk command with request input. Review a tested, pinned base-image refresh. |
| CVE-2026-141399 | css-what 6.2.2 selector serialization recursion. The service does not emit stylesheets. Review the compatible upstream selector dependency update. |
| CVE-2026-141400 | css-what 6.2.2 selector parsing recursion. The extraction path bounds selector length and catches parse errors. Review the compatible upstream selector dependency update. |
| CVE-2026-141401 | css-what 6.2.2 stylesheet rule boundaries. The service does not emit stylesheets. Review the compatible upstream selector dependency update. |

The reported css-what fix is 8.1.0. The current dependency tree uses 6.x
through Cheerio. Avoid forcing an untested major version into that tree.
These MEDIUM findings remain open for review and are not security clearance.

The locked Rust audit reports no vulnerabilities and six unmaintained
transitive crates without a fixed upgrade in its output. The warnings remain
visible in CI. Track upstream replacements for bincode, chrono, paste,
rustybuzz, ttf-parser and unsafe-libyaml.
