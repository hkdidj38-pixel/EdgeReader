# Licensing migration audit — MIT → Elastic License 2.0

Status: applied on PR #27 branch (not merged). Owner approval to merge
remains outstanding; merge/deploy/publish are not authorized by this doc.

## Findings (main vs PR #27 before this change)

- `LICENSE` was byte-identical MIT on `main` and on PR #27
  (`git diff origin/main HEAD -- LICENSE` empty): merging #27 as-is
  would have retained MIT. This change replaces it on the #27 branch,
  so the merge tree carries ELv2, not MIT.
- Neither `package.json` (root or `apify/`) declared a license field.
- `apify/browser/Cargo.toml` (project-owned bridge crate) declared MIT;
  vendored `oxibrowser-core`/`oxibrowser-render` declare MIT upstream.

## Changes applied

- `LICENSE`: official Elastic License 2.0 text. Source: Elastic's
  licensing page (`https://www.elastic.co/licensing/elastic-license`),
  cross-verified token-identical (modulo whitespace) against the SPDX
  canonical plain text (`spdx/license-list-data`, `Elastic-2.0.txt`,
  sha256 of fetched SPDX file
  `6448026f2e06ab3da9ed8ddda686694bba37179e88db92dea6d4aab516c957ea`).
  The LICENSE file itself is unmodified license text (no added copyright
  line inside it).
- SPDX identifier `Elastic-2.0` added: root `package.json`,
  `apify/package.json`, Apify Actor description (`apify/.actor/actor.json`),
  bridge crate (`apify/browser/Cargo.toml` → `Elastic-2.0`), README
  Licensing section, and `SPDX-License-Identifier: Elastic-2.0` headers
  on project-owned sources (`src/`, `apify/src/`, `scripts/`,
  `apify/browser/src/main.rs`), copyright `(c) 2026 hkdidj38-pixel`.
- EdgeReader is described as **source-available**, not OSI-approved
  open source, in README / Actor config / this document.

## Preserved third-party licensing (untouched)

- Vendored OxiBrowser (`apify/browser/vendor/**`): MIT, copyright
  project-oxi contributors — `UPSTREAM-LICENSE` and vendor manifests
  unchanged (verified: no diff under `vendor/`).
- npm/Rust dependencies retain their own licenses; moving the project
  license does not relicense dependencies. The production bundle's
  dependency notices are those of the respective upstreams.

## Contributor-rights audit — UNRESOLVED attestation required

Git authorship over the relevant history contains **no human external
contributor identity**, but several non-owner author identities whose
rights position the owner must attest to before merge/publish:

| Identity | Commits (main / #27-only) | Nature |
|---|---|---|
| `hkdidj38-pixel` (2 emails) | 59 / 26 | Repository owner |
| `kiloconnect[bot]`, `kilo-code-bot[bot]` | 22 / 0 | Owner's Kilo agent sessions |
| `Vibe Nuage Agent` / `Vibe Code` (Mistral) | 6 / 0 | Agent commits (quickstart/sonar/README fixes) |
| `dot <dot@localhost>` | 3 / 0 | Docs-only commits (2026-12-10) |
| `Codex <codex@openai.com>` | 0 / 3 | The #27 migration WIP commits from the handoff bundle |

This audit cannot, from git data alone, establish that the owner holds
rights to relicense agent/authored contributions under ELv2 (agency,
work-for-hire, or assignment). **Blocker for merge:** owner attestation
that all contributions by the above identities were made at the owner's
direction in the owner's repository and that the owner may relicense
them; if any contribution came from a person/entity the owner does not
hold such rights for, obtain written consent or exclude/replace that
contribution before merging. Until attested, treat the relicensing as
owner-asserted, not independently verified.

## Prior versions

Versions previously distributed under MIT retain their original MIT
licensing rights for those versions (`Copyright (c) 2026 hkdidj38-pixel`
as in the superseded MIT LICENSE, preserved in git history on `main`).
ELv2 applies to the project-owned code in this tree from the change
introduced here; it does not retroactively revoke MIT rights already
granted for earlier distributions.

## Consistency verification

- `LICENSE` present and ELv2; `git grep` for `Elastic-2.0` covers root/
  apify manifests, Actor config, bridge Cargo, README, and SPDX headers.
- Remaining `MIT` license declarations are third-party only
  (vendored OxiBrowser manifests + `UPSTREAM-LICENSE`, dependency
  manifests) — expected and preserved.
- Historical documents may still mention MIT/the old license; they are
  preserved evidence, not operative licensing terms.
