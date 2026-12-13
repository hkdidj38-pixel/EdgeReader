# Dependency audit — re-verified at PR #27 head

Method: `npm audit --json` (root and `apify/`, full and `--omit=dev`),
lockfile version extraction, reachability grep of first-party code.
`npm audit fix --force` was NOT run; no breaking downgrades applied.

## Counts (re-verified, unchanged from baseline)

| Package | info | low | moderate | high | critical | total |
|---|---|---|---|---|---|---|
| root (full = prod) | 0 | 0 | 4 | 0 | 0 | 4 |
| apify (full = prod) | 0 | 0 | 8 | 0 | 0 | 8 |

## Inventory by root cause

### A. css-what selector advisories (affects both trees)

- Affected (installed, both lockfiles): `css-what@6.2.2` via
  `css-select@5.2.2` via `cheerio-select@2.1.0` via `cheerio@1.2.0`.
  Root tree: `cheerio` is a direct production dependency. Apify tree:
  same chain arrives transitively via the `apify` SDK's crawlee stack.
- Advisories (moderate): css-what re-emits raw CSS structural delimiters
  (scope-escape in consumers that re-serialize selectors); deeply nested
  selectors overflow the parser call stack; serializing deeply nested
  ASTs exhausts the call stack. Reported rollups: `css-what`,
  `css-select`, `cheerio-select`, `cheerio` (4 in root; same 4 within
  apify's 8).
- Production reachability: root chain — YES, on the authenticated-only
  extract path (`src/core/extractor.ts` feeds agent-supplied selectors
  to cheerio). Apify chain (crawlee's cheerio) — NO first-party call
  path: this codebase uses only `Actor.init/getInput/openDataset/
  pushData/configuration/exit/fail` from the SDK and never imports
  crawlee (grep-verified); the bundled production code paths use the
  root cheerio chain above.
- Existing mitigations (root chain): selectors ≤20/request, ≤1000
  chars enforced pre-query (schema + extractor), per-selector errors
  caught (`INVALID_SELECTOR`/`SELECTOR_TOO_LONG`), output caps, auth
  required. Empirically (css-what 6.2.2): at-cap nesting (depth ~160)
  completes; beyond-cap nesting throws a catchable `RangeError` and
  the process survives; regression fixtures pin both sides
  (`tests/unit/extractor.test.ts`). We never re-serialize parsed
  selector ASTs to output, so the re-emission advisory has no sink here.
- Remediation options: (1) wait for cheerio/css-select to adopt a fixed
  css-what major (latest css-what is 8.x; installed 6.2.2 is held by
  `css-select@5.2.2`'s range; cheerio latest remains 1.2.0) — chosen,
  re-audit on dependency bumps; (2) npm `overrides` to force css-what
  8.x — rejected: untested major jump across the selector engine for a
  moderate, mitigated, authenticated-only issue; (3) audit-fix
  "fixes" suggested by the registry (`cheerio@0.22.0`, `apify@2.3.2`)
  are major downgrades — rejected per policy.
- Residual risk: LOW-MODERATE. Authenticated API-key holder can at
  worst trigger caught parser errors / brief CPU in extract; no
  unauthenticated or cross-tenant path reaches the selector engine.

### B. Apify SDK / crawlee storage chain (apify tree only)

- Affected: `apify@4.0.0` → `@crawlee/core@4.0.0`, `@crawlee/fs-storage`,
  `@crawlee/utils` (moderate rollups via `@crawlee/utils → cheerio`,
  i.e. the same css chain as A; no independent advisory root found).
- Reachability: SDK lifecycle/storage APIs used by `apify/src/main.ts`
  only; crawlee queues/storage not invoked. Residual risk LOW;
  remediation tracks upstream SDK releases (option 1 above).

## Conclusion

No high/critical vulnerabilities. All moderate findings share the
css-what root cause, are mitigated at our boundary, and have no
compatible fixed release in the installed major lines today. Re-run
this audit on every dependency bump; do not force-downgrade to chase
a zero count.
