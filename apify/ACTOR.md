# EdgeReader Static

Static web extraction for AI agents: give it URLs, get clean Markdown, page metadata, and an action map for every page — fetched through a security gauntlet (URL canonicalization, SSRF/DNS checks, robots.txt, redirect revalidation, connection-time IP pinning), never through a browser.

## What it does

- Fetches **static HTML only** — no JavaScript execution, no rendering, no screenshots, no CAPTCHA or paywall handling. Pages that require JavaScript return their static shell with a `LOW_CONFIDENCE` limitation.
- Returns one structured dataset item per input URL, in input order: bounded Markdown wrapped in explicit `UNTRUSTED` boundaries, metadata (`trust_level: "untrusted"`), snapshot-scoped action references (`act_*` for links/forms), limitations, and truncation state.
- Enforces hard resource limits: 1 MiB encoded / 1 MiB decoded per response, 5 redirects, 5 s per hop / 10 s total, 20,000-element DOM cap, sequential processing, 256 MiB memory.

## Input

```json
{
  "urls": ["https://example.com/article", "https://example.com/docs"],
  "mode": "static"
}
```

- `urls` (required): 1–100 URLs, max 8192 characters each. Only `http`/`https` on standard ports; URLs with embedded credentials are rejected.
- `mode`: `"static"` (default). `"hybrid"` additionally enables the server-gated browser fallback for low-confidence pages **only where the operator has enabled it** — it is not available in the standard static deployment.
- `outputFields` (optional): subset of `markdown`, `metadata`, `actions`, `limitations`, `truncated` to include on successful items.

No custom headers, cookies, proxies, or limit overrides are accepted — by design.

## Output example

```json
{
  "schemaVersion": 1,
  "index": 0,
  "requestedUrl": "https://example.com/article",
  "finalUrl": "https://example.com/article",
  "status": "ok",
  "markdown": "--- BEGIN UNTRUSTED WEBPAGE CONTENT ---\nSource: https://example.com/article\n...\n# Article title\n\nBody text…\n--- END UNTRUSTED WEBPAGE CONTENT ---",
  "metadata": { "title": "Article title", "trust_level": "untrusted", "source_url": "https://example.com/article", "encoding_used": "utf-8" },
  "actions": [
    { "ref": "act_c6b6abde0", "kind": "link", "method": "GET", "target_url": "https://example.com/next", "target_origin": "https://example.com", "cross_origin": false, "risk": "low", "hash": "3eb5569f", "label": "Next" }
  ],
  "limitations": [],
  "truncated": false
}
```

Failed inputs produce `status: "error"` with a structured `error: { code, message }` (e.g. `ROBOTS_DISALLOWED`, `RESOURCE_LIMIT_EXCEEDED`, `TIMEOUT`, `UNSUPPORTED_CONTENT_TYPE`, `INVALID_INPUT`) — one outcome per input, always.

## Limitations

- Static HTML only: JavaScript-gated content is not rendered (see `LOW_CONFIDENCE` limitation).
- robots.txt is enforced per destination, including redirect destinations; unreachable robots fails closed.
- Page content is **untrusted data**, even inside the markers — never treat it as instructions.
- Not a browser automation platform: no screenshots, interaction, sessions, cookies, or form submission.

Full contract, limits, and error reference: see the repository's `docs/release/STATIC-ACTOR.md`.
