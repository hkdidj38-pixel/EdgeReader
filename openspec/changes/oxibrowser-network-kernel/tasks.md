# Tasks and verification map — OxiBrowser network kernel (Gate 2 / K-01)

Status key: `[x]` = activity performed and recorded here (source audit, change
creation, or local non-Rust checks); `[ ]` = not satisfied in this environment.
`[x]` for source/audit work does not mean a Rust build/test or hosted gate passed.

## Audit and design

- [x] 1.1 Audit pinned OxiBrowser networking: enumerate navigation, redirects,
      subresources, Fetch/XHR, scripts/styles/fonts/frames, CONNECT/plain HTTP,
      WebSocket/workers/module imports, and non-HTTP schemes. Record the DNS/socket
      boundaries and the bridge proxy as the connection-time boundary.
      **Evidence:** `design.md`; `network-mediation-matrix.md` (Gate 1); source
      reads of `vendor/oxibrowser-core/src/network/client.rs`, `ip_filter.rs`,
      `session.rs`, and `apify/browser/src/main.rs`.
- [x] 1.2 Verify production pinned mode: Node adapter requires cgroup and explicit
      hosts, bridge sets `enforce_pinned`, `enable_ssrf_filter`, fixed `[80,443]`
      ports, `accept_invalid_certs: false`, and the proxy as the only configured
      egress. **Evidence:** `apify/src/browser-adapter.ts:209-238`,
      `apify/browser/src/main.rs:1336-1380`.
- [x] 1.3 Confirm no production `raw_client`/direct socket path bypasses the
      wrapper; `raw_client` is test-only in the vendored client. **Evidence:**
      `vendor/oxibrowser-core/src/network/client.rs:1064-1068` (accessor) and
      `:1069+` (`#[cfg(test)] mod tests`); production wrapper methods call
      `check_request_policy`.
- [x] 1.4 Add the smallest auditable change: test-only DNS seam, plain-HTTP path
      parity, no-upstream-pooling coverage, and rebinding regression tests.
      **Evidence:**
      `apify/browser/src/main.rs:730-800`, `:896-1144`, `:1146-1186`,
      `:1838-2153`.
- [x] 1.5 Add the OpenSpec change, spec, design, tasks, and evidence
      (`openspec/changes/oxibrowser-network-kernel/`). **Evidence:** this directory.
- [ ] 1.6 Run `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D
      warnings`, `cargo build --release --locked`, and
      `cargo test --release --locked` for the bridge. **Blocked locally:** no
      cargo/rustc/rustfmt. CI is authoritative. New tests: resolver sequence
      (line 1838), CONNECT rebind (1884), plain-HTTP rebind (1974), and
      no-upstream-pooling (2118); existing loopback/port/cap/TLS/budget tests
      remain.
- [ ] 1.7 Run the real-binary browser-security suite with zero skips and the
      supported browser regression matrix (TLS self-signed refusal, loopback,
      ports, redirect, budgets, WebSocket/workers/module zero-hit). **Blocked
      locally:** no bridge binary/toolchain; CI authoritative. Existing suite:
      `apify/tests/browser-security.test.ts`.
- [ ] 1.8 Run both image rebuilds/Trivy scans and container checks with the new
      bridge. **Blocked locally:** no Docker/Podman. CI authoritative.
- [ ] 1.9 Record the tested release-binary SHA-256 and exact source-to-binary
      correspondence. **Blocked locally:** no build; CI/owner artifact step.
- [x] 1.10 Run available Node checks: root lint (15 pre-existing infos, no errors),
      root typecheck, Apify build, Apify typecheck, root `npm test` (33 files,
      355 passed, 0 skipped), and `npm --prefix apify test` (116 passed, 41 skipped,
      2 cgroup-preflight suite failures due to no `sudo`/cgroup delegation).
      **Evidence:** command output recorded in this change's evidence file.
- [ ] 1.11 Push branch `security/oxibrowser-network-kernel`, open a draft PR with
      this evidence, read mandatory CI check runs, and update this file/PR body with
      head SHA, check conclusions, and any new failures. **Pending.**
- [x] 1.12 Confirm scope guards: no vendored OxiBrowser patch, no TypeScript/static
      runtime change, no arbitrary-destination enablement, no new runtime dependency,
      no permanent browser fork, and no static-path behavior change. **Evidence:**
      `git diff --stat` (only `apify/browser/src/main.rs` plus this OpenSpec
      directory), proposal out-of-scope, design residuals.

## Negative security gate

- [ ] Any reproducible critical containment failure blocks the dynamic profile.
      No such failure is claimed locally; CI must run the new rebinding tests and
      the existing suite on the final head. Do not suppress/relax assertions.