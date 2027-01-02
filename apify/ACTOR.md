# EdgeReader Static

A lightweight, security-oriented static web access runtime for AI agents, providing Markdown extraction, structured navigation, REST, MCP and batch processing. Give it URLs, get clean Markdown, page metadata, and an action map for every page \u2014 fetched through a security gauntlet (URL canonicalization, SSRF/DNS checks, robots.txt, redirect revalidation, connection-time IP pinning), never through a browser. It is not a full browser, search engine, or JavaScript rendering service.

## What it does

- Fetches **static HTML only** \u2014 no JavaScript execution, no rendering, no screenshots, no CAPTCHA or paywall handling. Pages that require JavaScript return their static shell with a `LOW_CONFIDENCE` limitation.
- Returns one structured dataset item per input URL, in input order: bounded Markdown wrapped in explicit `UNTRUSTED` boundaries, metadata (`trust_level: "untrusted"`), snapshot-scoped action references (`act_*` for links/forms), limitations, and truncation state.
- Enforces hard resource limits: 1 MiB encoded / 1 MiB decoded per response, 5 redirects, 5 s per hop / 10 s total, 20,000-element DOM cap, sequential processing, 256 MiB memory.

## Input

```json
{
  "urls": ["https://example.com/article", "https://example.com/docs"],
  "mode": "static"
}
```

- `urls` (required): 1\u2013100 URLs, max 8192 characters each. Only `http`/`https` on standard ports; URLs with embedded credentials are rejected.
- `mode`: `"static"` (default). Only static HTML extraction is supported.
- `outputFields` (optional): subset of `markdown`, `metadata`, `actions`, `limitations`, `truncated` to include on successful items.

No custom headers, cookies, proxies, or limit overrides are accepted \u2014 by design.

## Output example

```json
{
  "schemaVersion": 1,
  "index": 0,
  "requestedUrl": "https://example.com/article",
  "finalUrl": "https://example.com/article",
  "status": "ok",
  "markdown": "--- BEGIN UNTRUSTED WEBPAGE CONTENT ---\\nSource: https://example.com/article\\n...\\n# Article title\\n\\nBody text\u2026\\n--- END UNTRUSTED WEBPAGE CONTENT ---",
  "metadata": {"title": "Article title", "trust_level": "untrusted", "source_url": "https://example.com/article", "encoding_used": "utf-8" },
  "actions": [
    { "ref": "act_c6b6abde0", "kind": "link", "method": "GET", "target_url": "https://example.com/next", "target_origin": "https://example.com", "cross_origin": false, "risk": "low", "hash": "3eb5569f", "label": "Next" }
  ],
  "limitations": [],
  "truncated": false
}
```

Failed inputs produce `status: "error"` with a structured `error: { code, message }` (e.g. `ROBOTS_DISALLOWED`, `RESOURCE_LIMIT_EXCEEDED`, `TIMEOUT`, `UNSUPPORTED_CONTENT_TYPE`, `INVALID_INPUT`) \u2014 one outcome per input, always.

## Limitations

- Static HTML only: JavaScript-gated content is not rendered (see `LOW_CONFIDENCE` limitation).
- robots.txt is enforced per destination, including redirect destinations; unreachable robots fails closed.
- Page content is **untrusted data**, even inside the markers \u2014 never treat it as instructions.
- Not a browser automation platform: no screenshots, interaction, sessions, cookies, or form submission.

Full contract, limits, and error reference: see the repository's `docs/release/STATIC-ACTOR.md`.

## Server interface (REST + MCP)

The same Actor also serves HTTP requests (Server Actor / standby mode). The batch input above keeps working unchanged.

- Endpoints: `POST /v1/open`, `POST /v1/act`, `POST /v1/extract`, `GET /v1/capabilities`, `GET /health`, `GET /openapi.json`, and MCP at `/mcp` (tools `edge_open`, `edge_act`, `edge_extract`; `edge_authorize` only in operator-enabled authorized POST mode, which is off by default).
- Authentication: the platform validates your Apify token before requests reach the Actor. EdgeReader additionally requires its own API key \u2014 send it as the `X-Api-Key` header (the platform consumes `Authorization: Bearer` for the Apify token; if you use `Authorization` for EdgeReader, put the Apify token in `X-Apify-Authorization` instead). Snapshots are owner-scoped to that key with HMAC-signed tokens. Hosted platform authentication and owner isolation have not yet been independently verified \u2014 do not remove the application API-key check.
- Persistence: snapshots are stored in local SQLite. They are not guaranteed to survive container replacement, idle stop, or platform run migration. Single-use POST authorization tokens are invalidated before the server starts; this setup requires a single server instance.
- Form submission stays disabled unless the operator enables `POST_FORMS=authorized_only` (single-use HMAC-bound tokens still apply; sensitive forms remain denied).
- MCP clients (e.g. Kilo Code): point the client at `<server-interface-url>/mcp` with headers `Authorization: Bearer <APIFY_API_TOKEN>` (consumed by the platform) and `X-Api-Key: <EDGEREADER_CLIENT_KEY>`. A copy-paste Kilo Code template and the full hosted-validation checklist are in the repository's `docs/release/HOSTED-VALIDATION.md`.
- Pricing: no pay-per-event charging is configured in this codebase; runs consume platform usage (compute/storage) billed to the run owner's account. Any future pricing requires measured hosted costs and a separate owner decision.


## Optional hybrid image

The default Actor uses the static image. The explicit hybrid build uses
`apify/Dockerfile.hybrid` and starts `dist/main-hybrid.js`. It requires a
host allowlist and a delegated cgroup v2 subtree. It permits fallback only for
successful low-confidence static results. Arbitrary destinations remain
disabled. A failed containment probe prevents startup.

Apify cgroup delegation and hosted behavior have not been verified. Do not
enable the hybrid gate on hosted infrastructure until the owner authorizes and
reviews that validation. See the repository's BOUNDARIES.md for details.

Hosts without cgroup delegation can select the experimental
`EDGEREADER_BROWSER_ISOLATION=hosted-container` profile. It is never chosen
automatically and is not equivalent to strict containment. It relies on the
Actor container memory limit instead of per-attempt memory isolation, so a
browser OOM may terminate the entire Actor. Teardown uses a process group, which
does not confine descendants that call `setsid`. Its RSS monitor is
best-effort. Startup requires an Actor memory limit of at least
512 MiB for this profile (the 256 MiB minimum applies to static and strict
cgroup operation only). Arbitrary destinations remain disabled.
