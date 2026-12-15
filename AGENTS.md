# Edge Reader — Agent Instructions

Current architecture (source of truth): Node.js 24 + TypeScript on Apify
(static batch + standby server, local SQLite), with an experimental,
default-disabled Rust OxiBrowser hybrid subsystem. See `README.md`,
`BOUNDARIES.md`, `SECURITY.md`, and `docs/ARCHITECTURE.md`.

`AGENT.md` is the historical Cloudflare Workers build specification. It was
superseded by the Node/Apify migration (PR #27, `819d121`) and is preserved
as engineering history — do not implement against it. Where it conflicts
with the current architecture documents, the current documents win.

Never reintroduce Cloudflare Workers, D1, Wrangler, Chromium, Playwright,
Puppeteer or Selenium. Production browser execution stays disabled by
default; do not activate it without explicit owner authorization.
