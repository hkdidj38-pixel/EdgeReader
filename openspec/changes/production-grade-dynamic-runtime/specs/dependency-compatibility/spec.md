# Parser dependency compatibility and CVE closure

## ADDED Requirements

### Requirement: Patched parser resolution in both production trees

The root and Apify production dependency trees SHALL resolve Cheerio to the
patched artifact built from upstream commit `1cc073f4c70cc633a1e6dd95e0f1d2ab8235ff26`,
domutils to `4.1.2-patched`, and parse5 to `8.1.1`. No `domutils` below
`4.1.0` and no `parse5` below `8.1.1` entry SHALL remain in either lockfile
or installed tree. The root and Apify lockfiles SHALL reference the SHA-256
verified vendored artifacts.

#### Scenario: Lockfile resolution

- **WHEN** either `package-lock.json` or `apify/package-lock.json` is inspected
- **THEN** the Cheerio entry resolves to `vendor/cheerio-1.2.0-patched.tgz`,
  domutils resolves to `4.1.2-patched`, parse5 is `8.1.1`, and no vulnerable
  parser entry exists

#### Scenario: Clean production install

- **WHEN** `npm ci` runs from either lockfile
- **THEN** the installed tree contains the patched Cheerio/domutils/parse5
  versions and the selector engine resolves selectors without
  `adapter.isTag` errors

### Requirement: Compatibility shim is narrow and non-suppressive

The domutils `4.1.2-patched` artifact SHALL only re-export the six removed
type guards (`isTag`, `isText`, `isComment`, `isCDATA`, `isDocument`,
`isDirective`) from `domhandler@6.0.1`. It SHALL NOT alter the security-fixed
algorithms, add vulnerability exceptions, or weaken verification. The Cheerio
artifact SHALL be the upstream commit with the patched dependency ranges. No
transitive override SHALL force an incompatible version, and the selector
engine (`cheerio-select`/`css-select`) SHALL remain functional with the
patched domutils.

#### Scenario: Selector engine with patched domutils

- **WHEN** a selector query runs over the patched tree
- **THEN** it resolves without `adapter.isTag is not a function` and returns
  the expected nodes

#### Scenario: No suppression or exception

- **WHEN** `security/vulnerability-exceptions.json` is inspected
- **THEN** it remains an empty list and no reported finding is suppressed,
  concealed, or exempted

### Requirement: Regression coverage for the reported CVEs and parser behavior

The test suite SHALL include regression/proof-of-concept coverage for
CVE-2026-145164 (nested feed media multiplication), CVE-2026-145165
(`removeSubsets`/selector quadratic behavior), and CVE-2026-133245
(consecutive low surrogates), plus a parser compatibility fixture covering
extraction, selection, attributes, serialization, manipulation, malformed
HTML, and non-execution of script/style content. Tests SHALL run against both
the root and Apify trees and SHALL NOT be skipped when the required toolchain
is available.

#### Scenario: Surrogate pairing

- **WHEN** a document contains consecutive low surrogates (`U+DC00 U+DC00`)
- **THEN** parse5 8.1.1 and the patched Cheerio parse it without a
  `RangeError`

#### Scenario: Nested feed items

- **WHEN** N nested feed items each contain M media elements
- **THEN** the patched domutils returns one item with M media (total M), not
  N x M media objects

#### Scenario: Deep and wide documents

- **WHEN** 5,000 nested/wide elements or 10,000/20,000-deep documents are
  processed
- **THEN** the patched algorithms complete within the test budget without
  `RangeError` or quadratic blow-up

#### Scenario: Parser compatibility

- **WHEN** the compatibility fixture is parsed and queried
- **THEN** extraction, selection, attribute, serialization, manipulation, and
  malformed-HTML outputs match the pinned expectations

### Requirement: Reproducible provenance and CI evidence

Vendored artifacts SHALL be accompanied by upstream source/commit, build
recipe, patch rationale, and SHA-256 sums. `scripts/check-vendor-dependencies.mjs`
SHALL verify both vendor copies and both lockfile resolutions. CI SHALL run
the vendor check and record the SHA-256 of the exact tested Rust bridge binary
in an artifact and CI-EVIDENCE annotation. The hybrid Dockerfile SHALL remain
generated from the canonical Dockerfile.

#### Scenario: Vendor verification

- **WHEN** `sha256sum -c vendor/SHA256SUMS` and
  `node scripts/check-vendor-dependencies.mjs` run
- **THEN** all copies and lock resolutions pass and no vulnerable parser
  entry is reported

#### Scenario: Binary digest

- **WHEN** the actor lane builds and executes the bridge
- **THEN** CI emits the tested binary SHA-256 as a CI-EVIDENCE annotation and
  uploads `bridge-binary-digest.log`

#### Scenario: Hybrid Dockerfile sync

- **WHEN** `node scripts/sync-hybrid-dockerfile.mjs --check` runs
- **THEN** `apify/Dockerfile.hybrid` matches the generated canonical form