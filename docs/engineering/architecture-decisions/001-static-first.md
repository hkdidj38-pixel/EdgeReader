# ADR 001: one repository, static-first

**Status:** owner-selected direction; not an implemented migration.

## Decision

Keep one repository and one portable extraction and security core. Keep the existing Cloudflare Workers REST/MCP entry points, configuration and D1 storage compatible. Add a separate Node 24 Apify batch runtime only after implementation activation. Initial Actor acceptance is static-only, unmetered, and requires neither Wrangler nor D1.

Reuse [document processing](../../../src/core/pipeline.ts), [URL policy](../../../src/core/url-policy.ts), [transport limits](../../../src/core/fetcher.ts), [robots policy](../../../src/security/robots.ts) and [prompt boundaries](../../../src/security/prompt-boundary.ts). Isolate runtime bindings at the adapter boundary; do not duplicate parsing or policy. Keep the existing [D1 adapter](../../../src/storage/snapshots.ts) and on-wire snapshot behavior intact.

## Alternatives

- Two repositories or copied policy modules: rejected because they make correctness and upgrades diverge.
- A browser dependency in the first Actor: rejected because it couples a separately useful static product to unverified browser gates.
- A long-lived browser fork: avoid. Prefer an opt-in upstream live-HTML export or a thin pinned library runner after authorization. Preserve a bounded typed success or error contract and reapply the shared untrusted-content processor. The current proof writes a full buffer and does not bound allocation.

## Reconsideration gates

Do not enable browser output until both complete live serialization and independently enforced hosted network policy are verified. Do not enable metering until application budget control, authoritative receipt lookup and retry reconciliation pass approved checks. Reject unknown capability claims rather than silently weakening the baseline.
