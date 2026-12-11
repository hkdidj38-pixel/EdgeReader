# Static release candidate manifest — v0.1 (S6.1 integration)

## Identity

- Candidate branch: `integration/static-release-candidate-v0.1`
- Base: `aad297725dbbad07b1455a90d34c68537dbf656c` (PR #18 head = S4.1 state; ancestry includes PRs #14–#18 from `main` `83550db`)
- Head: this branch's tip (see PR)
- Target: `main` (draft PR; no merge performed by this milestone)

## Selected integration strategy: B (static closure only)

Chosen over A (full stack incl. browser PRs #19–#21) because the static release does not functionally depend on any browser change, and the smallest safe candidate minimizes review surface, image contents, and supply-chain exposure:

- **Included:** PRs #14–#18 ancestry (document core, Node transport, destination policy, static Actor, S4.1 memory/CI fixes) + S6-A release artifacts (contract/docs, current-spec `actor.json`, dataset schema, release-config check, CI static steps) + S5.2's classifier vector matrix (TS side) + `runtime-static` Docker stage.
- **Excluded:** all browser code (#19 bridge/adapter/hybrid-router, #20 proxy, #21 vendored patch), Rust CI steps, hybrid container steps. The static image therefore contains no browser binary, no Rust toolchain output, and no gate env wiring; hybrid mode is structurally unavailable (no adapter code in this tree at all).
- Nothing from later PRs is silently discarded: #19–#21 remain reviewable on their own branches and merge after this candidate without conflict risk to the static closure (they re-add browser files on top).

## Dependency closure (static candidate)

- Root: hono, cheerio, zod, @modelcontextprotocol/server (Worker); dev tooling pinned in `package-lock.json`.
- Actor: `apify@4.0.0` exact (client 3.0.0), esbuild/typescript/vitest dev. Bundle: esbuild ESM `dist/main.js` (~381 KiB), `apify` external.
- No Rust, no browser, no Cloudflare bindings in the static image.

## Verification evidence

See EVIDENCE.md S6.1 section for gate results on this candidate (local + CI). Static cgroup/resource evidence carries over from S4.1/S5.2 runs of the identical static code path (router/fetcher/document unchanged by the integration; only packaging/config/docs differ), plus candidate-specific CI container runs.

## Rollback

Revert this branch's integration commits to return to the exact PR #18 tree; abandoning the branch restores the stacked-PR status quo. No schema/migration/secret changes exist in the candidate.

## Excluded-but-preserved

Browser stack PRs #19/#20/#21 remain the system of record for hybrid work; this candidate neither merges nor supersedes them.
