# Vendored parser dependencies for Gate 1 CVE closure

This directory contains the two built npm artifacts required to remediate
CVE-2026-145164, CVE-2026-145165 (domutils) and CVE-2026-133245 (parse5)
without forcing incompatible transitive overrides.

The published Cheerio `1.2.0` depends on the vulnerable `domutils ^3.2.2` and
`parse5 ^7.3.0` chain and does not work with `domutils` 4 (`adapter.isTag` is
removed). No published Cheerio release depends on the patched parser chain.
The artifacts here pin the upstream patched Cheerio commit and a narrowly
patched domutils 4.1.2 that restores only the type guards the selector engine
imports.

## Provenance

### Cheerio `1.2.0-patched`

* Upstream source: `https://github.com/cheeriojs/cheerio`
* Upstream commit: `1cc073f4c70cc633a1e6dd95e0f1d2ab8235ff26`
  (`build(deps): bump domutils from 4.1.1 to 4.1.2 (#5869)`, 2026-12-16)
* Upstream manifest at that commit declares:
  `domutils ^4.1.2`, `parse5 ^8.1.1`,
  `parse5-htmlparser2-tree-adapter ^8.0.2`,
  `parse5-parser-stream ^8.1.1`, `htmlparser2 ^12.0.0`,
  `domhandler ^6.0.1`, `dom-serializer ^3.2.0`,
  `cheerio-select ^2.1.0`, `undici ^8.14.0`,
  `whatwg-mimetype ^5.0.0`, `encoding-sniffer ^1.0.2`.
* Build recipe: check out the commit, `npm install --ignore-scripts`,
  `npm run build` (tshy), `npm pack --ignore-scripts`.
* Artifact: `cheerio-1.2.0-patched.tgz`
* SHA-256: `d60a9b5d561403825de224f13c46c6e99efeaeb338fecaad1fc93651185e5dfe`

This is an upstream commit that has not been published to npm. It is pinned by
commit and by the artifact SHA-256 so the repository remains reproducible.

### domutils `4.1.2-patched`

* Upstream package: `domutils@4.1.2`
* Upstream artifact SHA-256:
  `dd94ffcc4ca6c168f7003293a2728f23a6ad1bd449e3abf32a4bd2f47ceece0b`
* Patch: append the following re-export to `dist/index.js` and
  `dist/index.d.ts`:

  ```js
  export { isTag, isText, isComment, isCDATA, isDocument, isDirective } from "domhandler";
  ```

  Rationale: `cheerio-select@2.1.0` and `css-select@5.2.2` import `isTag` from
  `domutils`. domutils 4.1.2 removed those type guards, so an unpatched 4.1.2
  makes the selector engine fail with `adapter.isTag is not a function`.
  The patch re-exports the equivalent guards from `domhandler@6.0.1`; it does
  not modify the security-fixed algorithms (`removeSubsets`, `findAll`,
  `getText`, `getFeed`, `compareDocumentPosition`, recursion bounds).
* Artifact: `domutils-4.1.2-patched.tgz`
* SHA-256: `8a0ce00797e7c20926661cdeac8eec17312be8b59ac560c0cbe044f0acb66dee`

## Resolution

Both manifests use the patched Cheerio artifact and an `overrides` entry that
resolves every `domutils` instance (including the nested
`cheerio-select`/`css-select` instances) to the patched domutils artifact.
The override is compatible with the selector engine only because of the
type-guard re-exports above; without them the patched Cheerio tree fails at
the first selector query. The security fixes are unchanged.

`apify/vendor/` contains byte-identical copies of both artifacts so the Apify
production tree (`npm ci` from `apify/package-lock.json`) can install offline
of the root vendor directory. `scripts/check-vendor-dependencies.mjs` verifies
the copies and the lockfile resolutions.

## Verification

```sh
sha256sum -c vendor/SHA256SUMS
node scripts/check-vendor-dependencies.mjs
npm test
npm run lint
npm run typecheck
npm --prefix apify run build
npm --prefix apify run typecheck
npm --prefix apify exec -- vitest run tests/parser-security.test.ts
```

Expected: all checksums match, the checker reports the patched Cheerio/domutils/
parse5 resolutions and no `domutils@3.2.2` or `parse5@7.3.0` entries, and all
tests pass. The regression tests include the upstream proof-of-concept shapes
for surrogate pairing, nested `removeSubsets`/search work, nested feed items,
and deep text extraction, plus a parser compatibility snapshot.

No vulnerability exceptions or suppressions are used. `security/vulnerability-exceptions.json`
remains an empty list.