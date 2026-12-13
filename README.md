# EdgeReader

EdgeReader converts static web pages into bounded Markdown, metadata and link/form action maps for tools and agents. This repository is being refactored to one Node.js 24 Apify Actor with two interfaces:

- **Server mode:** REST (`/health`, `/v1/capabilities`, `/v1/open`, `/v1/extract`, `/v1/act`) and MCP (`/mcp`). POST authorization is available only when explicitly enabled.
- **Batch mode:** 1–100 URLs, processed sequentially and emitted to an Apify Dataset.

Both use the shared static processor, URL and IP policies, robots enforcement, and a pinned Node HTTP transport. The standard Actor rejects browser and hybrid execution. JavaScript rendering, screenshots and CAPTCHA solving are not supported.

```mermaid
flowchart TD
  A[Apify Actor] --> B[Server: REST and MCP]
  A --> C[Batch: URL list]
  B --> D[Shared security and static processor]
  C --> D
  B --> E[Local SQLite snapshots and tokens]
  C --> F[Apify Dataset]
```

## Local checks

Use Node.js 24. Install dependencies in both packages with `npm ci` and `npm --prefix apify ci`. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:security`, `npm --prefix apify run typecheck`, `npm --prefix apify test`, `npm run build`, and `node scripts/check-static-release.mjs`. Additional lanes when available: `npm run typecheck:node`, `npm run typecheck:transport`, `npm run test:node`, `npm run test:transport`, `npm run test:policy`. The apify browser-bridge security tests require a locally built Rust bridge binary (`EDGEREADER_BROWSER_BINARY`); without it they are reported as skipped (13 tests) — a skip is not a pass. CI builds the bridge and runs them with the real binary.

Server mode uses the environment variables in `.env.example`; set them in the environment or secret manager because the file is not loaded automatically. `API_KEYS_HASHED` is a comma-separated list of SHA-256 hashes of client keys; `SERVER_SECRET` signs snapshots and authorization tokens. Do not commit raw keys or secrets. For local server mode, set `EDGE_READER_MODE=server`, then run `npm --prefix apify start` after building. Apify standby selects server mode from the platform configuration; a normal Actor run uses batch mode. Hosted standby routing remains unverified.

Server snapshots and POST tokens use local SQLite only (no Key-Value-Store mirroring in the supported runtime). Run exactly one active server instance: state and rate limits are not shared. Tokens from the previous process are invalidated at startup; snapshots may be lost if the container is replaced. POST is disabled by default. See [BOUNDARIES.md](BOUNDARIES.md) before enabling it. The retained Rust browser bridge and hybrid router are experimental, test-covered code only: they are not imported by the Actor entrypoint, are absent from the production bundle and the default (static-only) Docker image, and the Actor rejects `hybrid`/browser execution modes in batch input.

See [BOUNDARIES.md](BOUNDARIES.md) for SQLite's single-instance and restart limitations, authentication, network and prompt-injection risks. The Store release and hosted behavior are not yet validated; no pay-per-event charging is implemented.

## Licensing

EdgeReader is **source-available** software licensed under the **Elastic License 2.0** (`Elastic-2.0`; see [LICENSE](LICENSE)). It is not OSI-approved open source. The vendored OxiBrowser crates (`apify/browser/vendor/`) and other third-party dependencies retain their own licenses — notably MIT for OxiBrowser (`apify/browser/UPSTREAM-LICENSE`) — which are preserved unchanged. Versions distributed under the previous MIT license retain the rights granted by that license for those versions. See [docs/release/LICENSING.md](docs/release/LICENSING.md) for the migration audit.
