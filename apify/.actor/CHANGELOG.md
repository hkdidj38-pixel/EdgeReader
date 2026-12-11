# Changelog

## 0.2 — pure Apify runtime consolidation (S7, draft, not published)

- Dual execution in one Actor: batch input interface (unchanged) and Server Actor interface (`usesStandbyMode`, `/mcp` MCP path) serving the shared REST+MCP Hono app on the Apify container port.
- Snapshots: local `node:sqlite` transactional store mirrored to the Apify Key-Value Store; batch results still go to the Dataset. Authorization tokens remain process-local and fail closed after restart.
- No pricing/publication/hosted changes; pay-per-event proposal stays inactive.

## 0.1 — static release candidate (S6-A)

- Static-only EdgeReader Actor packaged for commercial review: bounded sequential extraction, shared destination policy, pinned Node transport, 1 MiB Actor fetch profile, 256 MiB memory lock.
- Current-spec `actor.json` (memory min/default/max = 256), dataset schema, static-only Docker target.
- Not published; hosted validation pending owner authorization.
