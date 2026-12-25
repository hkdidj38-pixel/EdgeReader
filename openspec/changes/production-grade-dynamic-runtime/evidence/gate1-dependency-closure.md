# Gate 1 parser dependency closure — evidence and verification record

**Record date:** 2026-12-25 UTC
**Repository:** `https://github.com/hkdidj38-pixel/EdgeReader`, PR #50 (draft)
**Working branch:** `gate1-security-closure` (based on PR head `8e9bd32f5a64903ebd5cb060b8f59fc1d1f3eff9`)
**Reference `main`:** `e712c64d004e303839c1d958663bbc2406cc309e` (merge base / PR base)
**Scope:** remediate CVE-2026-145164, CVE-2026-145165 and CVE-2026-133245 with the minimum compatible parser-chain changes; add regression tests; record the tested Rust bridge binary digest in CI; rebuild/scan images and obtain fresh Codacy/CI results on the final head. No merge, deploy, publication, or exception.

## 1. Baseline and advisory verification (VERIFIED_SOURCE)

- PR #50 head at task start: `8e9bd32f5a64903ebd5cb060b8f59fc1d1f3eff9` (draft, base `main`).
- `main` and PR merge base: `e712c64d004e303839c1d958663bbc2406cc309e`.
- Root and Apify manifests before this change: `cheerio ^1.0.0` resolving to published `1.2.0`; `domutils 3.2.2`; `parse5 7.3.0`; `htmlparser2 10.1.0`; `domhandler 5.0.3`; `dom-serializer 2.0.0`; `cheerio-select 2.1.0`/`css-select 5.2.2` (domutils 3.2.2); `undici 7.30.2`; `whatwg-mimetype 4.0.0`; `encoding-sniffer 0.2.1`.
- `security/vulnerability-exceptions.json` was and remains `[]`.

Advisory checks (OSV/GitHub Advisory Database, queried 2026-12-25):

| CVE | Advisory | Package | Affected | Fixed | Reachability |
|---|---|---|---|---|---|
| CVE-2026-145164 | GHSA-67qx-9g9r-35qr | domutils | `>=2.8.0, <=4.0.2` (`getFeed` nested item/media multiplication) | 4.1.0 | Reachable via untrusted HTML/XML parsing and feed extraction in the shared parser core |
| CVE-2026-145165 | GHSA-42h4-gpjh-8xhf | domutils | `>=1.3.0, <=4.0.2` (`removeSubsets` quadratic CPU) | 4.1.0 | Reachable via untrusted HTML and Cheerio `.find()`/selector context nodes |
| CVE-2026-133245 | GHSA-wp8c-jm64-5g84 | parse5 | `7.0.0` before `8.1.1` (consecutive low surrogates `RangeError`) | 8.1.1 | Reachable via untrusted HTML parsing through Cheerio |

The domutils advisory states: “cheerio 1.2.0 depends on domutils 3 and does not
work with domutils 4, so its users need the workarounds until a cheerio release
depends on domutils 4.1.0.” Registry checks on 2026-12-25 found the latest
published Cheerio is `1.2.0` (no 2.x) and it declares `domutils ^3.2.2` and
`parse5 ^7.3.0`; there is no published Cheerio release that depends on the
patched chain. Additional domutils advisories (CVE-2026-145166/145167/145168)
are also fixed in 4.1.0 and are covered by the 4.1.2 patch.

## 2. Minimum compatible selection and incompatibility proof (VERIFIED_RUNTIME)

Upstream Cheerio commit `1cc073f4c70cc633a1e6dd95e0f1d2ab8235ff26`
(`build(deps): bump domutils from 4.1.1 to 4.1.2 (#5869)`, 2026-12-16) declares
the patched chain: `domutils ^4.1.2`, `parse5 ^8.1.1`,
`parse5-htmlparser2-tree-adapter ^8.0.2`, `parse5-parser-stream ^8.1.1`,
`htmlparser2 ^12.0.0`, `domhandler ^6.0.1`, `dom-serializer ^3.2.0`,
`cheerio-select ^2.1.0`, `undici ^8.14.0`, `whatwg-mimetype ^5.0.0`,
`encoding-sniffer ^1.0.2`. It is not published; it is pinned by commit and by
the built artifact SHA-256.

Empirical incompatibility of the naive route (recorded before selecting the
shim):

- `cheerio@1.2.0` + `overrides.domutils=4.1.2` fails on the first selector
  query with `TypeError: adapter.isTag is not a function`.
- Root cause: `cheerio-select@2.1.0`/`css-select@5.2.2` call
  `DomUtils.isTag`; domutils 4.1.2 removed the type guards.
- Therefore the domutils 4.1.2 artifact is patched only by re-exporting the six
  removed guards from `domhandler@6.0.1`:

  ```js
  export { isTag, isText, isComment, isCDATA, isDocument, isDirective } from "domhandler";
  ```

  The patch is limited to those re-exports in `dist/index.js` and
  `dist/index.d.ts`; the security-fixed algorithms are untouched.

With that shim, the patched Cheerio tree passes 31/31 API/compatibility
checks (the only two failures are `replaceAll`/`detach`, which are not exported
by `cheerio/slim` and are not used by the repository) and the full root suite
(355 tests) passes. No transitive override forces an incompatible version; the
only override is domutils to the compatible patched 4.1.2 artifact.

### Resulting chains

| Package | Before | After |
|---|---|---|
| cheerio | published 1.2.0 (domutils 3.2.2 / parse5 7.3.0) | 1.2.0-patched (upstream `1cc073f`, domutils 4.1.2 / parse5 8.1.1) |
| domutils | 3.2.2 | 4.1.2-patched (security fixes from 4.1.0/4.1.2 + six type-guard re-exports) |
| parse5 | 7.3.0 | 8.1.1 |
| htmlparser2 | 10.1.0 | 12.0.0 |
| domhandler | 5.0.3 | 6.0.1 |
| dom-serializer | 2.0.0 | 3.2.0 |
| cheerio-select / css-select | 2.1.0 / 5.2.2 (domutils 3.2.2) | 2.1.0 / 5.2.2 with domutils 4.1.2-patched |
| undici | 7.30.2 | 8.14.1 |
| whatwg-mimetype | 4.0.0 | 5.0.0 |
| encoding-sniffer | 0.2.1 | 1.0.2 |
| entities | 4.5.0 / 7.0.1 nested | 9.0.0 / 8.1.0 nested |

Lockfile diff scope is limited to the parser chain and nested dedupe/removal
entries; no unrelated major dependency (Hono, Zod, MCP server, Apify, Rust)
was changed.

## 3. Vendored artifacts and reproducibility (VERIFIED_SOURCE / VERIFIED_RUNTIME)

- `vendor/cheerio-1.2.0-patched.tgz`
  - Upstream: `https://github.com/cheeriojs/cheerio` at
    `1cc073f4c70cc633a1e6dd95e0f1d2ab8235ff26`
  - Build recipe: checkout commit → `npm install --ignore-scripts` →
    `npm run build` (tshy) → `npm pack --ignore-scripts`
  - SHA-256: `d60a9b5d561403825de224f13c46c6e99efeaeb338fecaad1fc93651185e5dfe`
- `vendor/domutils-4.1.2-patched.tgz`
  - Upstream package `domutils@4.1.2`, upstream artifact SHA-256:
    `dd94ffcc4ca6c168f7003293a2728f23a6ad1bd449e3abf32a4bd2f47ceece0b`
  - Patch: append the six type-guard re-exports to `dist/index.js` and
    `dist/index.d.ts`
  - SHA-256: `8a0ce00797e7c20926661cdeac8eec17312be8b59ac560c0cbe044f0acb66dee`
- `apify/vendor/` contains byte-identical copies for the Apify production tree.
- `vendor/SHA256SUMS` and `scripts/check-vendor-dependencies.mjs` verify the
  copies and both lockfiles. `npm run check:vendor` reports:

  ```
  vendor dependency check OK
   - cheerio: patched upstream commit 1cc073f artifact (d60a9b5d...)
   - domutils: 4.1.2-patched (8a0ce007...), no domutils < 4.1.0
   - parse5: 8.1.1, no parse5 < 8.1.1
  ```

- `sha256sum -c vendor/SHA256SUMS` passes for all four copies.

## 4. Regression tests and local results (VERIFIED_RUNTIME)

New tests:

- `tests/security/parser-dependency-security.test.ts` (10 tests): lockfile
  closure in both manifests, installed runtime versions, patched domutils type
  guards, extraction/selection/serialization/manipulation compatibility,
  malformed HTML/script-style non-execution, parse5 surrogate pairing, the
  advisory 5,000-element `.find()`/`removeSubsets` budget, nested-feed media
  multiplication (500 nested items × 500 media → 1 item / 500 media), and
  10,000/20,000-deep text/search bounds.
- `apify/tests/parser-security.test.ts` (7 tests): Apify production lockfile
  closure (including the `@crawlee/utils` Cheerio dedupe), installed versions,
  the three CVE PoCs, deep bounds, and Apify-runtime extraction behavior.

Local results (non-root sandbox, uid 10001):

- `npm test`: **33 files / 355 tests passed** (includes the 10 new tests).
- `npm run typecheck`: pass.
- `npm run lint`: 0 errors (15 infos; pre-existing unsafe-fix/template-literal
  infos plus one new template-literal info; not failures).
- `npm run build` and `npm --prefix apify run build:hybrid`: pass.
- `npm run check:vendor`: pass.
- Apify typecheck: pass.
- Apify non-bridge suite (excluding `browser-security.test.ts`,
  `browser-cgroup.test.ts`, `hybrid-entry.test.ts`): **11 files / 108 tests
  passed**. New `apify/tests/parser-security.test.ts`: **7/7 passed**.
- Apify full suite excluding only `browser-security.test.ts`: 116 passed,
  15 skipped, 2 failed suites. The failures/skips are environmental:
  `browser-cgroup` and `hybrid-entry` require `sudo` to prepare a cgroup v2
  test hierarchy (`spawnSync sudo ENOENT`); the sandbox is non-root and has no
  sudo. `browser-security.test.ts` requires the real Rust bridge binary; the
  sandbox has no cargo/rustc/pkg-config or the build system libraries, so it
  was not run locally. The GitHub-hosted verify/actor lanes run these with
  sudo, Rust 1.96, and the built bridge.

## 5. CI/Docker changes

- `.github/workflows/verify.yml`
  - Node job: adds `npm run check:vendor` after installing both lockfiles.
  - Actor job: adds `Record tested bridge binary digest` (writes
    `bridge-binary-digest.log`, emits a CI-EVIDENCE annotation, fails if the
    binary is absent) and includes `bridge-binary-digest.log` in the actor
    lane evidence artifact and annotation emission.
- `apify/Dockerfile` / `apify/Dockerfile.hybrid`
  - Builder: copies root `vendor/` and `apify/vendor/` before the respective
    `npm ci` runs.
  - Runtime stages: copies `apify/vendor` to `/app/vendor` before the
    production `npm ci`, then removes `./vendor` after install so the final
    images do not carry the tarballs.
  - `apify/Dockerfile.hybrid` regenerated with
    `node scripts/sync-hybrid-dockerfile.mjs`; `--check` passes.

## 6. Remaining blockers and required fresh CI results (PENDING)

The local sandbox is non-root and lacks cargo/rustc, pkg-config, the Rust build
system libraries, Docker/Podman, and sudo. Therefore the following were not
executed locally; they are required for full closure and are exercised by the
GitHub-hosted CI on the final head:

1. Fresh Codacy Static Code Analysis on the new head.
2. Rebuild both images (`runtime-static`, `runtime-hybrid`) and run both Trivy
   image scans with the enforced vulnerability policy.
3. Locked Rust fmt/clippy/build/test and the real-binary browser security suite
   (26 tests, zero skips) with the built bridge.
4. Apify cgroup/hybrid-entry and full Apify suite under the CI sudo/cgroup
   setup, with zero required skips.
5. The exact tested bridge binary SHA-256 from the CI actor lane (the workflow
   now emits it; no local binary exists to hash).

These are recorded as PENDING/BLOCKED-BY-ENVIRONMENT, not as passing checks.
The OpenSpec task `1.6.5` remains unchecked until the fresh CI results are
recorded.

## 7. Merge-readiness decision

The dependency closure, provenance checks, and regression tests are complete
and locally green for every test that the non-root sandbox can execute. The
change is **not merged and not deployed**. Merge-readiness is conditional on
the fresh CI results in §6: both image scans passing, Codacy clear, the Rust
and real-binary browser-security suites green with zero skips, and the recorded
binary digest. If those pass, the PR is ready for owner merge approval; if any
fail, the failures/blockers are the remaining work. No vulnerability
suppression or exception is used.