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

Use Node.js 24. Install dependencies in both packages with `npm ci` and `npm --prefix apify ci`. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:security`, `npm --prefix apify run typecheck`, `npm --prefix apify test`, and `npm run build`.

Server mode uses the environment variables in `.env.example`; set them in the environment or secret manager because the file is not loaded automatically. `API_KEYS_HASHED` is a comma-separated list of SHA-256 hashes of client keys; `SERVER_SECRET` signs snapshots and authorization tokens. Do not commit raw keys or secrets. For local server mode, set `EDGE_READER_MODE=server`, then run `npm --prefix apify start` after building. Apify standby selects server mode from the platform configuration; a normal Actor run uses batch mode. Hosted standby routing remains unverified.

Server snapshots and POST tokens use local SQLite. Run exactly one active server instance: state and rate limits are not shared. Tokens from the previous process are invalidated at startup; snapshots may be lost if the container is replaced. POST is disabled by default. See [BOUNDARIES.md](BOUNDARIES.md) before enabling it.

See [BOUNDARIES.md](BOUNDARIES.md) for SQLite's single-instance and restart limitations, authentication, network and prompt-injection risks. The Store release and hosted behavior are not yet validated; no pay-per-event charging is implemented.
