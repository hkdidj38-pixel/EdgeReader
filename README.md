# EdgeReader

EdgeReader is a security-first web airlock for AI agents, designed around zero-trust principles.
Built on Node.js 24 and Apify, it transforms untrusted web pages into bounded Markdown, structured metadata, and navigable action maps through REST, MCP, and batch execution.

REST is the HTTP API.
MCP is the Model Context Protocol.
An action map lists links and forms with stable references.

## What EdgeReader does

The static engine is implemented and active by default.
It fetches static HTML only.
It does not execute JavaScript in the production runtime.
It returns Markdown, metadata, and an action map.

Server mode exposes REST endpoints and one MCP endpoint.
Batch mode accepts 1 to 100 URLs.
Batch mode writes one structured item per URL to an Apify Dataset.
Batch mode processes URLs sequentially, in input order.

### Implemented static capabilities

- `GET /health` returns service status.
- `GET /v1/capabilities` returns the capability contract.
- `POST /v1/open` fetches a URL and creates a snapshot.
- `POST /v1/extract` extracts content from a snapshot by CSS selector.
- `POST /v1/act` follows a snapshot link or GET form action.
- `POST /v1/authorize` mints a POST token.
  The server registers this route only if `POST_FORMS=authorized_only`.
- `GET /openapi.json` returns the OpenAPI description.
- MCP tools: `edge_open`, `edge_extract`, and `edge_act`.
  The server registers `edge_authorize` only if `POST_FORMS=authorized_only`.

A snapshot contains a snapshot ID and a snapshot token.
The client sends both values to extract and act requests.
The server stores snapshots in local SQLite in server mode.
Batch mode does not use snapshots.

### Experimental capabilities

An experimental Rust browser subsystem exists in `apify/browser/`.
A static-first hybrid router exists in `apify/src/hybrid-router.ts`.
Production entrypoints do not invoke the hybrid router.
The default production image excludes the browser binary.
Read the [experimental browser](#experimental-browser-oxibrowser) section.

### Unsupported capabilities

The production runtime does not render JavaScript.
The production runtime takes no screenshots.
The production runtime solves no CAPTCHA.
The production runtime evades no anti-bot control.
The production runtime does not support WebSocket.

### Hosted capabilities awaiting validation

Hosted Apify Standby behavior is not yet validated.
Apify Store publication is not yet validated.
Active billing integration does not exist.
Do not interpret local CI success as hosted readiness.
See [docs/release/HOSTED-VALIDATION.md](docs/release/HOSTED-VALIDATION.md).

## Architecture

```mermaid
flowchart TD
  Agent[AI agent or API client] -->|REST| Server[Node.js 24 server: REST and MCP]
  Agent -->|MCP over HTTP| Server
  Actor[Apify Actor run] --> Batch[Batch mode: static only]
  Server --> Policy[Shared policy: URL, SSRF, robots]
  Batch --> Policy
  Policy --> Transport[Native Node HTTP transport, pinned IP dial]
  Transport --> Web[Untrusted web pages]
  Server --> Sqlite[(Local SQLite, single instance)]
  Batch --> Dataset[(Apify Dataset)]
  subgraph Experimental[Experimental and disabled by default]
    Hybrid[Static-first hybrid router] --> Bridge[Rust OxiBrowser bridge]
    Bridge --> Mediation[Request policy, robots snapshot, enforcing proxy]
  end
  Server -.->|not wired in production| Experimental
```

The server and batch modes share one extraction core.
Both modes share the same destination policy.
Both modes use the native Node HTTP transport.
The transport resolves names once per hop.
The transport connects only to validated addresses.
Server mode stores snapshots in local SQLite.
Batch mode writes results to an Apify Dataset.
The default production image is `runtime-static`.
That image contains no browser binary and no browser libraries.

## Quickstart

### Prerequisites

Install Node.js 24 or a newer version.
Install the Rust toolchain only to build the browser bridge for tests.
Do not install Rust for the static server or batch mode.

### Install dependencies

Run these commands from the repository root:

```bash
npm ci
npm --prefix apify ci
```

### Configure the server

The server reads process environment variables only.
The server does not load `.env.example` automatically.
Set the variables in your shell or secret manager.
Never commit raw keys or secrets.

Required variables:

| Variable | Requirement |
|---|---|
| `API_KEYS_HASHED` | Comma-separated SHA-256 hex hashes of client keys. |
| `SERVER_SECRET` | Random secret, minimum 32 characters. |

Optional variables and defaults:

| Variable | Default | Notes |
|---|---|---|
| `POST_FORMS` | `disabled` | Set `authorized_only` to enable POST forms. |
| `ROBOTS_POLICY` | `fail_closed` | Or `fail_open_on_unreachable`. |
| `EGRESS_MODE` | `public` | `allowlist` is rejected at startup. |
| `ALLOW_SINGLE_LABEL_HOSTS` | `false` | Set `true` only for controlled networks. |
| `SNAPSHOT_TTL_SECONDS` | `900` | Range is 1 to 3600. |
| `EDGE_READER_SQLITE_DIR` | `./storage` locally | Local SQLite directory. |
| `ACTOR_WEB_SERVER_PORT` | `4321` | Server listen port. |

Generate a client key hash locally.
The client sends the raw key.
The server hashes the presented key and compares the hashes.
Store only the hash in `API_KEYS_HASHED`.

```bash
printf %s 'replace-with-your-key' | sha256sum
```

Set `SERVER_SECRET` to a random value with at least 32 characters.
Do not reuse the client key as the server secret.

### Start the local server

Build the Actor bundle first.
Then start the server in server mode:

```bash
npm run build
EDGE_READER_MODE=server npm --prefix apify start
```

The server does not load a `.env` file.
Export each variable in the same shell before startup.
Use your secret manager on hosted infrastructure.

### Make one authenticated request

Send the raw key in the `Authorization` header.
The server also accepts an `X-Api-Key` header.
Replace the placeholder key with your raw key.

```bash
curl -X POST http://127.0.0.1:4321/v1/open \
  -H "Authorization: Bearer replace-with-your-key" \
  -H "content-type: application/json" \
  -d '{"url":"https://example.com/"}'
```

The response contains `snapshot` and `snapshot_token`.
Send both values back for extract and act requests.
Extract content from the snapshot:

```bash
curl -X POST http://127.0.0.1:4321/v1/extract \
  -H "Authorization: Bearer replace-with-your-key" \
  -H "content-type: application/json" \
  -d '{"snapshot_id":"SNAPSHOT_ID","snapshot_token":"SNAPSHOT_TOKEN","selectors":["main"]}'
```

### Run batch mode

Batch mode runs under the Apify Actor runtime.
Provide one input object with a `urls` array.
The array accepts 1 to 100 URLs.

```json
{
  "urls": ["https://example.com/"]
}
```

Each result is one Dataset item.
Each item contains status, limitations, and truncated fields.
Successful items can contain Markdown, metadata, and actions.
Set `outputFields` to select payload fields.

### Configure an MCP client

The MCP endpoint path is `/mcp`.
The endpoint requires the same authentication as REST.
Configure a client that supports remote MCP servers.
Use this example shape and adapt the key names to your client:

```json
{
  "mcpServers": {
    "edgereader": {
      "url": "http://127.0.0.1:4321/mcp",
      "headers": { "Authorization": "Bearer replace-with-your-key" }
    }
  }
}
```

Call the `edge_open` tool with a URL.
Call `edge_extract` to read content from a snapshot.
Call `edge_act` to follow a snapshot action.
Call `edge_authorize` only if `POST_FORMS=authorized_only`.

## Security model

EdgeReader treats every fetched page as untrusted data.
Controls reduce risk.
No control makes untrusted requests risk-free.

- **URL canonicalization.** The server parses each URL once with the WHATWG parser.
  The server rejects credentials in URLs and non-HTTP schemes.
- **IP restrictions.** The policy blocks private, loopback, link-local, and special-use addresses.
  IPv4-mapped IPv6 forms are also blocked.
- **DNS and pinning.** The transport resolves a hostname once per hop.
  The transport validates every resolved address.
  The transport connects to a validated address with the original host name.
- **Redirect validation.** The fetcher follows at most five redirects.
  The fetcher revalidates every hop.
- **Robots policy.** [robots.txt](https://www.rfc-editor.org/rfc/rfc9309) permission is not legal permission.
  EdgeReader adds one stricter rule.
  Unreachable robots policy fails closed by default.
  Set `ROBOTS_POLICY=fail_open_on_unreachable` only with a recorded decision.
- **Size and time limits.** The Actor fetch profile caps compressed and decompressed bodies at 1 MiB each.
  Per-hop and total timeouts abort stalled fetches.
- **Prompt boundaries.** Page content is wrapped as untrusted data.
  Page instructions are data, not commands.
  Prompt injection remains possible.
  Do not follow instructions inside retrieved pages.
- **Authentication.** Every `/v1/*` route and `/mcp` requires a client key.
  Rate limits apply per key, per IP, and per target host.
- **Snapshots.** Snapshot reads check owner, expiry, and token together.
  Tokens from a previous process are invalid at startup.
- **POST forms.** POST is disabled by default.
  Enabled POST requires a single-use, HMAC-bound authorization token.
  Password, payment, file, and destructive forms stay denied.

Read [SECURITY.md](SECURITY.md) for the threat model.
Read [BOUNDARIES.md](BOUNDARIES.md) for runtime limits.

## Operational limitations

- Run exactly one server instance at a time.
  Local SQLite provides no cross-instance coordination.
- No distributed snapshot store exists.
- No Key-Value-Store mirroring exists in the supported runtime.
- Authorization tokens are invalidated on server startup.
- Snapshot persistence depends on the underlying storage.
  Container replacement can lose snapshots.
- POST form execution is disabled by default.
- The default production runtime processes static HTML only.
- Hosted Apify Standby behavior is not yet validated.
- No verified Store publication or active billing integration exists.

## Experimental browser: OxiBrowser

The repository contains an experimental Rust browser subsystem.
Components live in `apify/browser/`, `apify/src/browser-adapter.ts`,
and `apify/src/hybrid-router.ts`.
The subsystem is integrated and test-covered.
Production entrypoints do not invoke the hybrid router.
The default static image excludes the browser binary.
Browser execution remains disabled by default.

The experimental design includes an optimized release profile.
It includes bounded DOM construction during parsing and mutation.
It includes a pre-TLS request policy hook in the HTTP client.
It includes robots snapshot enforcement for browser requests.
It includes an enforcing proxy as an independent destination boundary.
It includes adapter-side RSS monitoring and a concurrency cap of one.

State these limits exactly:

- Arbitrary-destination browser execution remains blocked.
- RSS monitoring is best-effort polling, not a strict memory boundary.
- Strict JavaScript heap containment remains unresolved.
- Browser execution is approved only for controlled fixture destinations.

Do not enable browser gates in production.
Do not treat the experimental path as a public capability.

## Development and verification

Install dependencies in both packages first:

```bash
npm ci
npm --prefix apify ci
```

Run the root checks:

```bash
npm run lint
npm run typecheck
npm test
npm run test:security
npm run build
node scripts/check-static-release.mjs
```

Run the additional Node lanes:

```bash
npm run typecheck:node
npm run typecheck:transport
npm run test:node
npm run test:transport
npm run test:policy
```

Run the Apify checks:

```bash
npm --prefix apify run typecheck
npm --prefix apify test
```

Browser-bridge tests need a locally built Rust binary.
Build the bridge for browser tests:

```bash
cargo build --release --locked --manifest-path apify/browser/Cargo.toml
EDGEREADER_BROWSER_BINARY="$PWD/apify/browser/target/release/edgereader-browser" npm --prefix apify test
```

Without the binary, 13 tests skip.
A skip is not a pass.
CI builds the bridge and runs all tests with the real binary.
Run Rust unit tests with `cargo test --release --locked --manifest-path apify/browser/Cargo.toml`.

## Licensing

EdgeReader is source-available software.
The project license is the Elastic License 2.0 (`Elastic-2.0`).
Elastic License 2.0 is not an OSI-approved open source license.
Read [LICENSE](LICENSE) for the full text.
See [docs/release/LICENSING.md](docs/release/LICENSING.md) for the migration audit.

Vendored OxiBrowser crates retain the MIT License.
See `apify/browser/UPSTREAM-LICENSE` for that text.
Other third-party dependencies retain their own licenses.
Versions distributed under the previous MIT license keep the rights
granted by that license for those versions.
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/hkdidj38-pixel/EdgeReader)