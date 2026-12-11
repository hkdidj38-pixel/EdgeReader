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

## S3 implementation verification (stacked feature branch, not merged)

Dependency gate at execution: PR #14 OPEN draft vs `main` (MERGEABLE/CLEAN, CI SUCCESS, head `f1620e0`) and PR #15 OPEN draft vs S1 branch (MERGEABLE/CLEAN, CI SUCCESS, head `c8354ee39c76559ef431ec66983db4a84b24bf3d` == reported). Both unmerged ⇒ S3 branch `feature/s3-shared-network-security` stacked from `c8354ee`, PR targeted at the S2 branch. Code commit `2349293359492a0b4447a84a2f88270b07b613c1`. Host: Linux x86_64, Node **24.22.1**, npm **11.19.1**. Baseline on the S2 head: lint/typechecks 0, test 260/260, security 87/87, test:node/test:transport 0, dry-run 0 (1,671.69 KiB / 335.15 KiB gzip).

Architecture: one gate order for every page hop in the shared fetcher — canonicalize (url-policy) → SSRF classification/precheck → destination policy (`src/security/destination-policy.ts`, robots via the existing parser/cache; `ROBOTS_DISALLOWED`/`ROBOTS_UNREACHABLE`, fail-closed on error) → transport request. `pipeline.openUrl`, REST `act`, and MCP `edge_act` now use this identical path (their initial-only robots pre-checks were removed); robots-mode retrieval is exempt from the hook (non-recursive) and keeps bounded cached retrieval plus the same-authority robots-redirect rule. Intentional externally visible change: a redirect into a robots-denied/unreachable destination now fails closed with zero requests to that destination (previously returned its snapshot); initial-denial codes/messages families are preserved (`ROBOTS_*` 403; messages now surface through the fetch-failure mapping). `/v1/capabilities` adds `redirect_destination_robots_enforcement`; `ssrf.guarantee` remains `"none"`.

Node connection-time binding: each transport invocation resolves once (injected lookup or `node:dns`), validates **every** address with the shared `classifyAddress` (blocked/malformed/empty/failed ⇒ reject before dialing, no fallback), then dials a validated IP directly with the original `Host` header and, for HTTPS, original-hostname SNI with `rejectUnauthorized: true` always set. `agent: false` (no pooled reuse); fetcher retries re-invoke the transport and re-validate; abort during resolution dials nothing. Fixture predicate/lookup injection is test-only surface; production defaults use the shared classifier.

Fixture outcomes (`npm run test:policy`, 26 checks): allow/deny initial; deny with query path; same-origin redirect denied (denied page zero hits) and allowed; cross-origin redirect allowed and denied (zero hits on denied origin); robots 5xx fail-closed (zero hits) and fail-open; robots cache bounds retrieval to one fetch per origin; robots.txt cross-authority redirect rejected fail-closed; same-authority robots redirect followed then enforced; SSRF-deny indeterminate ⇒ zero page/robots requests; blocked-literal redirect never reaches transport; redirect loop evaluates policy 3× and stops at cap. Node pinning: one-resolution success with Host preserved; mixed/blocked-only/empty/malformed/failed resolutions denied with zero connections; rebinding-shaped second resolution denied per-invocation; no connection reuse; default transport denies loopback literal pre-dial; abort releases sockets; self-signed TLS fixture rejected (verification on, zero HTTP hits). What this does not prove: public-DNS/CA behaviour, hosted runtime behaviour, or Worker socket pinning (impossible via Workers `fetch()`; residual TOCTOU unchanged).

| Local command | Exit | Observation |
|---|---:|---|
| `npm ci` | 0 | No dependency changes in S3 |
| `npm run lint` | 0 | 69 files checked |
| `npm run typecheck` / `typecheck:node` / `typecheck:transport` | 0 | All three lanes |
| `npm test` | 0 | 269/269 across 28 files (260 baseline + 9 policy tests; capabilities mitigation assertion updated for the new enforced control) |
| `npm run test:security` | 0 | 87/87 across 8 files |
| `npm run test:node` / `test:transport` / `test:policy` | 0 | S1 checks; S2 25 checks (harness updated to fixture predicate under S3 defaults); S3 26 checks |
| `npm run dry-run` | 0 | Bundle 1,672.81 KiB / 335.31 KiB gzip (S2 head: 1,671.69 / 335.15) |
| `git diff --check` | 0 | Clean |

**S4 decision: GO** for the next local implementation phase only — shared policy implemented, redirect destinations checked pre-request with zero-request proof, robots fail-closed, Node connection-time binding verified at the transport boundary (resolve-once, classify-all, dial-IP, Host/SNI, TLS on), Worker + transport regressions green, limitations documented. This is not authorization for hosted production execution. Remaining blockers for any hosted arbitrary-URL use: S4 Actor packaging/review, private hosted validation, and the unchanged Worker TOCTOU residual (`guarantee: "none"`). Rollback: revert the S3 commits on the stacked branch (restores initial-only robots pre-checks); no schema/migration/secret/wire change to undo.

## S4 implementation verification (stacked feature branch, not merged) — PARTIAL

Dependency gate: PRs #14/#15/#16 all OPEN drafts, MERGEABLE/CLEAN, CI SUCCESS, heads `f1620e0`/`c8354ee`/`6002fd2a5e7f1c885a4df9de9af8497be97325f5` (== reported), unmerged ⇒ branch `feature/s4-static-apify-actor` stacked from `6002fd2`, PR targeted at the S3 branch. Code commit `be58377640774853f0b9f90dc2db2bf8863678df`. Host: Linux x86_64, Node **24.22.1**, npm **11.19.1**. Baseline on S3 head: lint/typechecks 0, test 269/269, security 87/87, test:node/transport/policy 0, dry-run 0 (1,672.81 KiB / 335.31 KiB gzip). **Docker is unavailable in this sandbox** (`docker: command not found`, no podman/buildah): the image build/run gate is **unverified** — see blockers.

Architecture/contracts: `apify/src/router.ts` validates bounded input (1..100 URLs ≤8192 chars, `mode:"static"` only, optional `outputFields` subset; unknown fields incl. headers/credentials/proxy/policy/limit overrides rejected with `INVALID_INPUT` before any network use; `.actor/input_schema.json` mirrors this with `additionalProperties:false`), then sequentially per URL: canonicalize → shared destination policy (robots fail-closed) → pinned Node transport + shared fetcher (dual caps, timeouts, redirect cap) → `core/document.processDocument`. Output `schemaVersion:1` items carry index, requestedUrl, finalUrl, status, and on success markdown/metadata/actions/limitations/truncated (untrusted boundaries preserved), on failure a sanitized fixed-message `error{code,message}` — exactly one per accepted input, stable order, streamed incrementally to the dataset. `apify/src/main.ts` is SDK lifecycle only (init/getInput/openDataset/pushData/exit, `Actor.fail` on sanitized input failure); no charging calls, no token locally, no D1/Worker globals. Dependencies pinned exact: `apify@4.0.0` (client 3.0.0 per SDK system-info banner; crawlee 4.0.0 transitive, unused by Actor code paths beyond SDK internals), dev `typescript@5.9.3`, `esbuild@0.28.2`, `vitest@4.1.12`. Bundle: esbuild ESM 379.8 KiB, `apify` external. Built `dist/main.js` executed locally: valid batch exits 0, missing-input exits 1, outcomes land in local dataset storage.

Local SDK evidence (`npm --prefix apify test`, 28 tests, plain Node vitest): portability goldens equal `processDocument` outputs; localhost identity/gzip/deflate/Brotli decode-once, exact/minus-one dual caps, unsupported content type, robots + redirect-destination denial with zero page hits, per-hop timeout; real SDK storage: two runs (named datasets `run-a`/`run-b`, tmp storage, `INPUT.json` readback) produce deep-equal stored items for a mixed 5-URL batch (ok, ok-malformed, ROBOTS_DISALLOWED, INVALID_INPUT, UNSUPPORTED_CONTENT_TYPE) in stable index order. Root vitest now excludes `apify/**` (an initial S4 draft that let workerd discover Actor tests failed 11 — fixed by exclusion, Worker suite back to exact 269).

Memory (methodology: fresh Node process per fixture, scripted in-memory transport, 10 sequential URLs each, `/proc/self/status` VmHWM peak; sandbox `process.resourceUsage().maxRSS` is non-informative here): imports baseline ≈105 MiB; small 253 B/doc ≈105 MiB peak; medium 51 KB/doc ≈115 MiB; large 403 KB/doc ≈151 MiB; xlarge 2.0 MB/doc ≈413 MiB default heap, ≈341 MiB with `--max-old-space-size=128` (set in the Dockerfile runtime env as a mitigation). The 256 MiB engineering target is **missed at near-cap document sizes**; treat as a hosted-sizing blocker, not a guarantee either way.

| Local command | Exit | Observation |
|---|---:|---|
| `npm ci` (root) / `npm --prefix apify ci` | 0 / 0 | Both lockfiles install clean |
| `npm run lint` | 0 | 69 files |
| `npm run typecheck` / `typecheck:node` / `typecheck:transport` / `npm --prefix apify run typecheck` | 0 | All lanes |
| `npm test` | 0 | 269/269 across 28 files |
| `npm run test:security` | 0 | 87/87 |
| `npm run test:node` / `test:transport` / `test:policy` | 0 | S1/S2/S3 checks unchanged |
| `npm run dry-run` | 0 | 1,672.81 KiB / 335.31 KiB gzip (unchanged) |
| `npm --prefix apify test` | 0 | 28/28 across 3 files (real local SDK storage) |
| `npm --prefix apify run build` | 0 | `dist/main.js` 379.8 KiB ESM bundle |
| `docker build -f apify/Dockerfile .` | 127 | **NOT RUN — docker unavailable in sandbox; image unverified** |
| `git diff --check` | 0 | Clean |

**S5 decision: NO-GO.** Blockers: (1) Docker image build/runtime unverified locally (CI `actor-image` lane added in `.github/workflows/verify.yml` but not observed here); (2) near-cap peak memory exceeds the 256 MiB target. Everything else — local SDK execution, dataset reproducibility, shared-core reuse, input/output contracts, resource limits, Worker/transport/security regressions — passes. Rollback: revert the S4 commits on the stacked branch; no Worker/schema/secret change to undo.

## S4.1 memory optimization and container verification (stacked fix branch)

Base S4 head `9eccf3e78e2d3fce10c41141b4db423cdc8cc442` (PR #17). Code commits `4e287b0` + `1807293` on `fix/s4-actor-memory-and-container`. Host: Linux x86_64, Node 24.22.1 locally (CI image node:24-alpine reports v24.24.0), npm 11.19.1.

**CI diagnosis (PR #17 run 48722041568):** Worker lane SUCCESS; the other three lanes FAILED in clean environments — root `typecheck:transport` had absorbed `apify/src/main.ts` (missing `apify` types in root lane), Actor typecheck could not resolve `cheerio/slim`/`hono` (masked locally by root `node_modules`), and the Docker builder failed resolving `cheerio/slim` for the same reason. Fixes: narrow `apify/tsconfig.transport.json` for the root lane; install root lockfile in the Actor CI job and Docker builder before the apify lockfile. First fix-branch run (48726278011) built the image but the run step failed on mounted-dir ownership (`chmod 777 ci-out`); second run **48726763672: all four lanes SUCCESS**, including docker build, non-root uid assertion, and a `--memory=256m` container run that wrote and verified the dataset item (`INVALID_INPUT` fixture outcome). Peak cgroup memory was not captured by the CI step (limit enforced, run completed); local container execution was not possible (no Docker in sandbox) — the builder steps were additionally simulated in a clean copy (root ci → apify ci → esbuild bundle → local run, exit 0).

**Verified bottlenecks (stage profile, 2 MB fixture, fresh processes):** `selectMain` scoring via `$(node).text()` cost +35 MiB transient garbage (heapUsed 15.6→50.4 MiB, live heap after GC 16 MiB — heap *capacity* expansion, not retention); markdown truncation created a `TextEncoder` per character (stage 424 ms). DOM clone was **not** the spike (in-place strip showed the same candidate allocation until text-length building was removed).

**Optimizations (all output-equivalent; Worker suite 271/271 incl. exact document/markdown goldens):** walker-based collapsed text-length/link-density in readability (no string building); in-place readability stripping inside `processDocument` after metadata/action-map (clone still default for other callers); arithmetic UTF-8 byte counting + regex trailing-whitespace + single-pass escaping in markdown; `processDocument` `includeContentHtml` option (default true; Actor passes false); Actor server-defined fetch profile `ACTOR_FETCH_LIMITS` 1 MiB encoded / 1 MiB decoded (Worker 2/3 MiB unchanged, input cannot override, over-profile ⇒ structured `RESOURCE_LIMIT_EXCEEDED`); Dockerfile allocator env (`--max-old-space-size=128 --max-semi-space-size=4`, `MALLOC_ARENA_MAX=2`).

**Benchmark (`npm run bench:memory`, fresh process/cell, 16 KiB-chunked transport, batch 10, tuned actor cells; before = S4 head code):** peak VmHWM before→after — small 98→97 MiB, medium 102→102, large 123→118, cap1m (1 MB) 146→134–141, dense (215 KB, ~18k elements) 178→160–178, unicode 129→113, gzip-cap1m 144→141; latency p50 cap1m 551→122–147 ms, unicode 98→17 ms, dense 203→116–158 ms. cap1m batch=100 plateaus at ~143–150 MiB (no cross-item growth). Worker-limits xlarge (2 MB, untuned): 436→300 MiB, p50 470→134 ms — still above 256 MiB, hence the Actor profile. Under the Actor profile, xlarge returns structured errors at ~104 MiB. Output byte totals identical before/after in every cell. Secondary string-chunked methodology (earlier mem-one runs) measured higher peaks (cap1m tuned ≈247 MiB after opts vs ≈350 MiB before); transport chunking materially affects transient churn — both methodologies are recorded here, neither is a hosted guarantee.

**Supported envelope (proposed, owner-decision-gated):** Actor documents ≤1 MiB encoded and decoded, all other Worker parser/element caps unchanged. Measured peaks within that envelope ≤178 MiB in the chunked benchmark (dense worst case). **S5 readiness: NO-GO pending explicit owner approval of the 1 MiB Actor trade-off** — all other S4.1 criteria pass (regressions green, docker build+run verified in CI, memory reproducible). Rollback: revert the S4.1 commits on the fix branch (restores pre-optimization code, Worker limits in Actor, and prior CI wiring); benchmark script remains usable on any commit.

## Experimental static and billing behavior

- Pure core typechecked with Node 24 and Web types. Existing orchestration does not: [configuration](../../src/config.ts) and [snapshot storage](../../src/storage/snapshots.ts) use Worker D1, and the current fetch pipeline includes a stream type mismatch on the Node-only lane.
- With a disposable raw Node transport and SDK **4.0.0** / client **3.0.0**, two local dataset runs each wrote ten byte-identical corresponding rows. Gzip passed at 181 encoded / 650 decoded bytes; either cap minus one failed. Deflate passed; corrupt compression and non-HTML were rejected. Raw transport kept encoded byte accounting separate from decoded bytes. Brotli passed only with a scratch codec translation. The redirect-policy check was scratch-only; allowed navigation passed and refused paths received no fixture request. None of those adapter changes is in the product.
- With the released SDK's local pay-per-event simulator, a scratch guard rejected an explicit zero budget. After synthetic ambiguous acknowledgments and output failures, recovery finished with three simulated charges and three output rows. The check exercised one sequential writer and used the local simulation log as its oracle. No real charge or hosted receipt semantics were tested.

## Experimental rendering behavior

OxiBrowser **v0.28.0**, Rust **1.96.0**, pinned upstream commit [b6a591e](https://github.com/project-oxi/oxibrowser/tree/b6a591efb3f66eff0343dcb7bc460d0206a05388). Standard CLI cached HTML and CDP outer HTML did not represent one live hydrated fixture. A direct public Rust library probe using [the session snapshot](https://github.com/project-oxi/oxibrowser/blob/v0.28.0/crates/oxibrowser-core/src/session.rs) and [the upstream serializer](https://github.com/project-oxi/oxibrowser/blob/v0.28.0/crates/oxibrowser-core/src/js/dom_serializer.rs) emitted hydrated HTML from the owned redirect and async-script case. Subsequent cases tested deep Unicode DOM, malformed markup and typed readiness failure. This is library feasibility, not a shipped CLI normalization, hosted network guarantee, full encoding matrix, or production memory bound.
