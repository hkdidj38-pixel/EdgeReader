# Verification and experimental evidence

## Verified repository baseline

Commit `7497f0b21bde42441b0fbf8145146fdaf6d0a11d`, Linux x86_64, Node **24.22.3**, npm **11.21.3**, Wrangler **4.169.1**. [CodeQL run](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/48481587469) succeeded; local checks are distinct.

| Local command | Exit | Observation |
|---|---:|---|
| `npm ci --ignore-scripts --no-audit --no-fund` | 0 | Locked install, 187 dependencies |
| `npm run lint` | 0 | 64 files checked |
| `npm run typecheck` | 0 | Existing Worker type environment |
| `npm test` | 0 | 247/247 tests across 26 files |
| `npm run test:security` | 0 | 87/87 across 8 files; subset of the full suite |
| `npm run dry-run` | 0 | Local bundle 1,670.43 KiB, 334.91 KiB gzip |

The workerd suite emitted a cancellation diagnostic despite its successful exit. These checks do not certify a hosted service. Quickstart was intentionally skipped because it deploys and applies remote migrations. The repository scripts and locked versions are in [package.json](../../package.json) and [package-lock.json](../../package-lock.json).

## S1 implementation verification (feature branch, not merged)

Base commit `83550db8c06ebd6495b7c7224affa95c1eb1b2ae` (= audited main; `origin/main` unchanged at execution). Branch `feature/s1-runtime-independent-core`; code commit `6a3f35df06f0f415f7174d195191f1236ad4a426` (`refactor(core): isolate runtime-independent document processing`). Host: Linux x86_64, Node **24.22.1**, npm **11.19.1**.

Before outputs were captured from the pre-extraction `pipeline.ts` for fixed URL/timestamp fixtures (valid, malformed, Unicode, metadata, Markdown, action map, LOW_CONFIDENCE, truncation, prompt-injection, content-HTML limit, element cap). After extraction, `src/core/document.ts` outputs deep-equalled the captured set exactly. The committed goldens in `tests/unit/document.test.ts` (13 tests) encode the same expectations.

| Local command | Exit | Observation |
|---|---:|---|
| `npm ci` | 0 | Also re-run clean after the `@types/node` lockfile change, exit 0 |
| `npm run lint` | 0 | 66 files checked (baseline 64) |
| `npm run typecheck` | 0 | Existing Worker type environment unchanged |
| `npm run typecheck:node` | 0 | `tsconfig.node.json`: ES2024 + DOM + Node types only; `--listFilesOnly` shows 9 `src/` files in the graph (document, parser, readability, markdown, metadata, action-map, errors, prompt-boundary, types) and 0 matches for `src/config`, `src/storage`, or `cloudflare:` |
| `npm test` | 0 | 260/260 across 27 files (247 baseline + 13 new equivalence tests) |
| `npm run test:security` | 0 | 87/87 across 8 files |
| `npm run dry-run` | 0 | Bundle 1,670.45 KiB / 334.88 KiB gzip (baseline at `83550db`: 1,670.43 / 334.91) |
| `npm run test:node` | 0 | Native Node 24 execution of `document.ts` (valid-golden, unicode, truncation, content-limit, element-cap checks) |
| `git diff --check` | 0 | No whitespace errors |

Baseline at `83550db` before changes: lint 0, typecheck 0, test 247/247, security 87/87, dry-run 0 — same results as the table above minus the 13 new tests. No pre-existing failures were observed or concealed; the workerd cancellation diagnostic appeared in both runs with exit 0.

Architecture decision: `MAX_CONTENT_HTML_BYTES` moved to `document.ts` as the single canonical constant; `storage/snapshots.ts` imports and re-exports it, and the slice remains a string-length slice (UTF-16 code units), not encoded bytes. `pipeline.ts` re-exports `processDocument`/`DocumentOutputs`; routes and MCP were not modified. `errors.ts` enters the pure graph for `ApiError` (Hono is a type-only import there, erased at runtime). Remaining limitations: S2 transport and S2–S6 unimplemented; SSRF/robots redirect findings intentionally untouched. Rollback: revert the S1 branch commits; no schema, migration, or wire change to undo.

## S2 implementation verification (stacked feature branch, not merged)

S1 gate at execution: PR #14 OPEN draft against `main`, `MERGEABLE`/`CLEAN`, CodeQL/Sonar checks SUCCESS, head `f1620e01083cdaa4db7bc276e3975f75c6e71749` (== reported), 12 changed files exactly as recorded for S1; `origin/main` unchanged at `83550db`. S1 unmerged ⇒ S2 branch `feature/s2-native-node-transport` stacked from `f1620e0`, PR targeted at the S1 branch. Code commit `2f668cc6857f4bc1d7da5d14b162f9ff21222753`. Host: Linux x86_64, Node **24.22.1**, npm **11.19.1**. Baseline on the S1 head before changes: lint/typecheck/typecheck:node/test:node 0, test 260/260, security 87/87, dry-run 0 (1,670.45 KiB / 334.88 KiB gzip).

Transport architecture: `src/core/fetcher.ts` gained the `TransportFn`/`TransportResponse` port (status, normalized headers, encoded entity-body stream, idempotent `cancel()`, AbortSignal); the existing loop (canonicalize → SSRF precheck → manual redirects → content-type gate → dual caps → timeouts → one bounded GET retry) is shared and unchanged in behavior, with `fetchFn` injection preserved and the Worker `Response` adapted to the port. `src/core/body-codec.ts` is the single-pass decoder boundary (Worker default `DecompressionStream`, semantics preserved incl. HTTP `br` passthrough); `consumeBody` now counts decompressed bytes by actual chunk `byteLength` before text decoding and cancels reader/counting/transport on every exit. `apify/src/node-http-transport.ts` implements the port on `node:http`/`node:https`: one request per invocation (`agent: false`), no redirects, no implicit decompression, pull-based backpressure, request-header allowlist (credentials dropped), URL userinfo rejected, socket teardown on cancel/abort/timeout/failure. `createNodeBodyDecoder()` maps gzip/deflate/`br` to `node:zlib` Gunzip/Inflate/BrotliDecompress with source-error forwarding (without it, an upstream cap throw crashes the bridge — caught by the harness during development). No new runtime dependencies (`node:*` builtins only; `@types/node` was already added in S1). Pure document graph verified unchanged (`tsconfig.node.json --listFilesOnly`: no fetcher/body-codec/apify entries).

Fixture results (`npm run test:transport`, 25 checks, localhost only): direct raw identity/gzip/deflate/Brotli byte-exact with exactly one request each; header filtering; 302 returned unfollowed; stream cancellation, pre-response abortion, and socket timeout each release server sockets; non-http(s)/credentialed URLs rejected. Pipeline (shared fetcher + Node decoder via a localhost dialer wrapper): identity/gzip/deflate/Brotli decode exactly once to the original payload; exact encoded+decoded caps pass together; either cap minus one rejects with `RESOURCE_LIMIT_EXCEEDED`; corrupt gzip → `UPSTREAM_FAILURE`/`decode` with socket released; unsupported encoding → `UPSTREAM_FAILURE`; unsupported content type → `UNSUPPORTED_CONTENT_TYPE`; Unicode split mid-emoji across chunks decodes intact; per-hop timeout → `TIMEOUT` with socket released; redirect loop stops at the shared cap (3 hits for cap 2); mid-body failure releases sockets and the server serves the next request; Worker decoder identity/gzip compat spot-checked (full Worker compat is the workerd suite).

| Local command | Exit | Observation |
|---|---:|---|
| `npm ci` | 0 | Re-run after all lockfile-affecting changes (none in S2 beyond S1) |
| `npm run lint` | 0 | 67 files checked |
| `npm run typecheck` | 0 | Worker environment unchanged |
| `npm run typecheck:node` | 0 | S1 document lane unchanged |
| `npm run typecheck:transport` | 0 | `apify/tsconfig.json` (transport + fetcher graph) |
| `npm test` | 0 | 260/260 across 27 files (no regressions; new Node tests are fixture scripts, not workerd tests) |
| `npm run test:security` | 0 | 87/87 across 8 files |
| `npm run test:node` | 0 | S1 native document checks |
| `npm run test:transport` | 0 | 25 checks listed above |
| `npm run dry-run` | 0 | Bundle 1,671.69 KiB / 335.15 KiB gzip (S1 head: 1,670.45 / 334.88; delta is body-codec + port plumbing) |
| `git diff --check` | 0 | No whitespace errors |

Security boundary: URL validation (url-policy), DNS prechecks (ssrf), transport behavior, and connection-time enforcement remain distinct layers. S2 establishes **no** complete SSRF protection and no production readiness for arbitrary URLs; the adapter is fixture-only until S3. Existing SSRF/robots policies untouched; `POST_FORMS` remains disabled; no browser, hosted access, AutoActor, or charges. S3 prerequisites: awaited pre-request destination policy on every hop (incl. redirect destinations), verified connection-time enforcement for the Node connector, fail-closed indeterminate decisions. Rollback: revert the S2 commits on the stacked branch; no schema/migration/secret/wire change to undo, and the S1 branch remains independently revertible.

## Experimental static and billing behavior

- Pure core typechecked with Node 24 and Web types. Existing orchestration does not: [configuration](../../src/config.ts) and [snapshot storage](../../src/storage/snapshots.ts) use Worker D1, and the current fetch pipeline includes a stream type mismatch on the Node-only lane.
- With a disposable raw Node transport and SDK **4.0.0** / client **3.0.0**, two local dataset runs each wrote ten byte-identical corresponding rows. Gzip passed at 181 encoded / 650 decoded bytes; either cap minus one failed. Deflate passed; corrupt compression and non-HTML were rejected. Raw transport kept encoded byte accounting separate from decoded bytes. Brotli passed only with a scratch codec translation. The redirect-policy check was scratch-only; allowed navigation passed and refused paths received no fixture request. None of those adapter changes is in the product.
- With the released SDK's local pay-per-event simulator, a scratch guard rejected an explicit zero budget. After synthetic ambiguous acknowledgments and output failures, recovery finished with three simulated charges and three output rows. The check exercised one sequential writer and used the local simulation log as its oracle. No real charge or hosted receipt semantics were tested.

## Experimental rendering behavior

OxiBrowser **v0.28.0**, Rust **1.96.0**, pinned upstream commit [b6a591e](https://github.com/project-oxi/oxibrowser/tree/b6a591efb3f66eff0343dcb7bc460d0206a05388). Standard CLI cached HTML and CDP outer HTML did not represent one live hydrated fixture. A direct public Rust library probe using [the session snapshot](https://github.com/project-oxi/oxibrowser/blob/v0.28.0/crates/oxibrowser-core/src/session.rs) and [the upstream serializer](https://github.com/project-oxi/oxibrowser/blob/v0.28.0/crates/oxibrowser-core/src/js/dom_serializer.rs) emitted hydrated HTML from the owned redirect and async-script case. Subsequent cases tested deep Unicode DOM, malformed markup and typed readiness failure. This is library feasibility, not a shipped CLI normalization, hosted network guarantee, full encoding matrix, or production memory bound.
