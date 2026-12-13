# Licensing migration audit — MIT → Elastic License 2.0

Status: applied on PR #27 branch (not merged). This document records the
audit and the owner's licensing authorization. It is not legal advice;
merge/deploy/publish remain subject to separate owner approval.

## Owner authorization (recorded 2026-12-12)

The repository owner and maintainer, **yuvraj Singh (hkdidj38-pixel)**,
authorizes the migration of project-owned code from MIT to the Elastic
License 2.0 (ELv2), to the extent the owner possesses the necessary
relicensing rights. The owner states that **Codex, Vibe, Kilo Code and
Dot were AI engineering tools operating under the owner's direction**
during development of this project, and that the presence of AI coding
agent identities in Git history must not by itself be treated as an
unresolved external human contributor conflict.

Git authorship is preserved exactly as-is (no history rewrite, no
authorship concealment). This authorization is the owner's statement of
rights; it is **distinguished from independently verified legal
ownership**, which this audit does not claim (see Remaining
uncertainties).

## What changed

- `LICENSE`: owner's copyright line from the latest `main`
  (`Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel)`, main commits
  `3048f5d`/`1527101`) followed by the official Elastic License 2.0
  text. Source: Elastic's licensing page
  (`https://www.elastic.co/licensing/elastic-license`), cross-verified
  token-identical (modulo whitespace) against the SPDX canonical plain
  text (`spdx/license-list-data`, `Elastic-2.0.txt`, sha256 of fetched
  SPDX file
  `6448026f2e06ab3da9ed8ddda686694bba37179e88db92dea6d4aab516c957ea`).
  Merge resolution (PR #27): main carried only a 74-byte LICENSE stub
  (copyright line + `...`); the PR carried the full text. Semantic
  resolution kept the owner's copyright line and the full official text.
- SPDX identifier `Elastic-2.0`: root `package.json`, `apify/package.json`,
  Actor config (`apify/.actor/actor.json`), bridge crate
  (`apify/browser/Cargo.toml`), container image labels
  (`org.opencontainers.image.licenses` in `apify/Dockerfile` runtime
  stages), README Licensing section, and
  `SPDX-License-Identifier: Elastic-2.0` headers on project-owned
  sources (`src/`, `apify/src/`, `scripts/`, `apify/browser/src/main.rs`),
  copyright `(c) 2026 yuvraj Singh (hkdidj38-pixel)`.
- EdgeReader is described as **source-available**, not OSI-approved
  open source, in README / Actor config / this document. Objective
  (owner-stated): keep source publicly accessible while protecting
  commercial value against unauthorized hosted-service redistribution
  prohibited by ELv2.

## Third-party license inventory (preserved, untouched)

- Vendored OxiBrowser (`apify/browser/vendor/**`): MIT, copyright
  project-oxi contributors — `UPSTREAM-LICENSE` and vendor manifests
  unchanged (verified: no diff under `vendor/`). The minimal vendored
  patch is documented in `apify/browser/VENDOR-PATCH.md`.
- npm/Rust dependencies retain their own licenses (see lockfiles);
  relicensing project-owned code does not relicense dependencies, and
  every third-party copyright/license notice remains as distributed by
  its upstream. No exclusive copyright is claimed over third-party or
  AI-generated material beyond the owner's stated rights basis.

## Contributor provenance

| Identity | Commits (main / #27-only) | Context (owner-stated) |
|---|---|---|
| `hkdidj38-pixel` (2 emails) | 59 / 26 | Repository owner |
| `kiloconnect[bot]`, `kilo-code-bot[bot]` | 22 / 0 | Kilo Code agent sessions under owner direction |
| `Vibe Nuage Agent` / `Vibe Code` (Mistral) | 6 / 0 | Vibe AI agent commits under owner direction |
| `dot <dot@localhost>` | 3 / 0 | Dot AI tool, docs-only commits (2026-12-10) |
| `Codex <codex@openai.com>` | 0 / 3 | Codex agent commits (handoff bundle WIP) |

No human external contributor identity appears in Git authorship.

## Prior versions

Versions previously distributed under MIT retain their original MIT
licensing rights for those versions (superseded MIT LICENSE,
`Copyright (c) 2026 hkdidj38-pixel`, preserved in git history). ELv2
applies to project-owned code in this tree from the licensing change;
it does not retroactively revoke MIT rights already granted.

## Verified findings

- Pre-change, `LICENSE` was byte-identical MIT on `main` and PR #27 —
  merging PR #27 unmodified would have retained MIT. After the merge
  resolution above, the integrated tree carries the owner's copyright
  line plus the full official ELv2 text, not MIT and not the stub.
- `Elastic-2.0` is consistent across LICENSE, both package manifests,
  Actor config, bridge Cargo manifest, container labels, README, and
  SPDX source headers (spot-verified by grep; see PR report).
- Remaining `MIT` license declarations in tracked files are third-party
  only (vendored OxiBrowser + `UPSTREAM-LICENSE`, dependency-locked
  metadata) — expected and preserved. Historical documents mentioning
  MIT are preserved evidence, not operative terms.

## Remaining genuine legal uncertainties

1. This audit relies on the owner's authorization for AI-tool commits.
   Whether each tool's terms, the owner's account terms, or applicable
   law assign/confirm sufficient rights in agent-produced code for
   ELv2 relicensing has **not** been independently legally verified.
2. No CLA, assignment, or contributor agreement exists in this
   repository; future external contributions would need one (or an
   inbound=outbound policy) before being accepted under ELv2.
3. Dependency licenses (notably the Apify SDK/crawlee and cheerio
   chains) were inventoried by manifest, not by full legal review of
   every transitive notice; distribution should ship upstream notices
   as generated (e.g. from lockfiles) at release time.
4. ELv2 is a source-available license, not OSI-approved; downstream
   packagers/distributions must not be described as "open source"
   under that term.
