# Edge Reader

A stateless, signed-snapshot web reader built on Cloudflare Workers, Hono, `cheerio/slim`, and D1.

Edge Reader fetches a URL once, parses static HTML in a single pass, and returns sanitized Markdown, structured metadata, and a snapshot-scoped action map stored briefly in D1. **It is a static reader — not a browser automation platform.** No JavaScript execution, no rendering, no screenshots — ever.

The single source of truth for the build is [`AGENT.md`](./AGENT.md) (self-contained specification). `edge-reader-architecture-review.md` is rationale only.

## Build status — phase log

Build proceeds strictly phase by phase (AGENT.md §6). A phase starts only when the previous gate is green: `npm run lint && npm run typecheck && npm test` **plus** the phase-specific criteria.

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Scaffold, tooling, `/health` | **Complete — gate green (2026-11-30)** |
| 1 | URL policy + SSRF core | Not started |
| 2 | Fetcher, robots, parser, markdown | Not started |
| 3 | D1 snapshots, signing, action refs, capabilities | Not started |
| 4 | POST authorization | Not started |
| 5 | MCP adapter, rate limiting, observability | Not started |
| 6 | Hardening, OpenAPI, docs, benchmarks | Not started |

### Phase 0 — what was built

- Exact §5 project tree as doc-comment-only stubs (one responsibility per file), except `src/mcp/` which is deliberately absent until Phase 5 (§3 forbids MCP scaffolding earlier).
- `package.json` with the §4 locked stack: `hono` ^4, `cheerio` ^1 (`cheerio/slim`), `zod` ^4.5 (`zod/mini`); dev tooling only: `wrangler` 4.169.1 (≥ 3.80), `vitest` 4.1.12 + `@cloudflare/vitest-pool-workers` 0.23.0, `@biomejs/biome` 2.6.9, `typescript` 5.9.3.
- `tsconfig.json`: TypeScript strict + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` (§2.14); Workers runtime types generated offline via `wrangler types` into `worker-configuration.d.ts` (no extra dependency).
- `wrangler.toml` exactly per §4: `compatibility_date = "2026-11-01"`, `nodejs_compat`, `POST_FORMS=disabled`, `ROBOTS_POLICY=fail_closed`, `EGRESS_MODE=allowlist`, `ALLOW_SINGLE_LABEL_HOSTS=false`, `SNAPSHOT_TTL_SECONDS=900`.
- `GET /health` → `{ "status": "ok", "version": "1.0.0" }` (Hono app in `src/app.ts`, entry `src/index.ts`), with an offline smoke test (`tests/unit/health.test.ts`) running inside workerd.
- `vitest.config.ts` (workers pool, offline), `biome.json` (lint + format), `.gitignore`, `.dev.vars.example` (secret names only, §16), static landing `public/index.html` (no untrusted content; not yet served).
- `migrations/0001_initial.sql` is a comment-only placeholder; the §11 schema lands in Phase 3.

**Gate result (measured 2026-11-30):** `npm run lint` ✓ · `npm run typecheck` ✓ · `npm test` ✓ (1 test, offline) · `wrangler deploy --dry-run` ✓ (Total Upload 62.28 KiB / gzip 15.95 KiB).

### Phase 0 — what was NOT built

- **No business logic of any kind.** No URL validation, no SSRF checks, no fetcher, no robots handling, no HTML parsing, no Markdown conversion, no metadata extraction, no action map, no selector extraction.
- No D1 binding, no real migrations, no snapshots, no signing, no ownership checks.
- No `/v1/*` endpoints (`open`, `act`, `extract`, `authorize`, `capabilities` are stubs), no auth middleware, no rate limiting, no error taxonomy.
- No POST authorization flow (POST stays disabled by default; the flow arrives in Phase 4).
- No MCP (Phase 5), no OpenAPI/`/docs`/sweeper/benchmarks (Phase 6). `public/index.html` exists but asset serving is not wired up yet.
- **All CPU/memory/throughput numbers are UNMEASURED** until the §14 benchmark suite runs in Phase 6. The bundle size above is the only measured number so far.

## Target capabilities (v1 spec — not yet implemented)

- Static HTML fetching and parsing (`text/html`, `application/xhtml+xml`)
- Deterministic Markdown conversion with untrusted-content boundaries
- Metadata extraction (`<title>`, meta description, canonical, Open Graph, validated JSON-LD)
- Snapshot-scoped action maps (`act_*` references for links and validated `GET` forms)
- CSS selector extraction over stored snapshots (`POST /v1/extract`)
- RFC 9309 `robots.txt` enforcement (fail-closed on `5xx` or timeout)
- Machine-readable capability contract (`GET /v1/capabilities`) and OpenAPI 3.1 (`GET /openapi.json`)

## Explicitly NOT supported (v1 non-goals, AGENT.md §3)

Edge Reader does not execute client-side code or emulate a browser. The following are out of scope by design and will never be scaffolded in v1:

- JavaScript execution or SPA hydration; browser rendering / Browser Run fallback; screenshots
- CAPTCHA solving, paywall circumvention, infinite scroll, multi-step browser sessions
- WebSockets / SSE, OAuth popups
- File uploads (`type="file"`), password fields (`type="password"`), payment/checkout forms
- State-changing `POST` forms by default (Phase 4 adds an explicit, single-use, HMAC-bound authorization flow; deny categories stay denied even with a token)
- Durable Objects, R2, KV (snapshots live in D1 only)
- Multi-tenant auth beyond a single API-key set; admin UI; server-side rendering of untrusted content
- MCP before Phase 5

## Security & residual risk disclosures

- **SSRF residual risk (not SSRF-proof).** Edge Reader applies layered SSRF controls (canonical WHATWG URL parsing, private/special-use IPv4/IPv6 blocking, per-hop manual redirect validation, DNS prechecks). Cloudflare Workers `fetch()` cannot pin connections to a pre-resolved IP, leaving a DNS rebinding / TOCTOU window. v1 SSRF protection is **defense-in-depth**, never "SSRF-proof". Residual SSRF risk is **MEDIUM** in public-fetch mode and **LOW** in egress-allowlist mode. Complete pinning requires a separate egress proxy (v2, strict mode).
- **Prompt injection residual risk — documented, not "solved" (§8.6).** All page content is wrapped in UNTRUSTED boundaries and returned as data, never instructions; metadata lives in a separate structured field. A persuasive page can still influence a downstream model. The defense is that damage requires a separate single-use authorization token plus human approval, and Edge Reader holds no credentials. Edge Reader never auto-executes an instruction found in a page.
- **Untrusted content.** All extracted Markdown, metadata, and action labels originate from external webpages and are treated strictly as untrusted data.
- **Robots.txt.** Respecting `robots.txt` is a crawler-politeness control under RFC 9309 — **not legal permission and not access authorization**.
- **No credential forwarding.** The caller's `Cookie`/`Authorization` headers and operator secrets are never sent upstream; outgoing `User-Agent`, `Accept`, `Accept-Encoding` are fixed constants. No API keys, tokens, cookies, passwords, or page content are logged in plaintext.

## Local development & verification

```bash
npm install
npm run lint && npm run typecheck && npm test   # phase gate (tests run offline in workerd)
npx wrangler deploy --dry-run                   # Phase 0 gate criterion
npx wrangler types                              # regenerate worker-configuration.d.ts after wrangler.toml changes
```

Secrets: copy `.dev.vars.example` to `.dev.vars` locally (names only in the example); use `wrangler secret put` in production. Never commit real values.

## Open decisions (least-surface-area choices, AGENT.md §17)

1. **`AGENT.md` materialized at repo root** from the attached specification (the checkout contained only `LICENSE` + `README.md`). Added verbatim; outside the §5 tree, flagged here per §5.
2. **Biome chosen** over ESLint+Prettier (§4 allows either): one dev dependency instead of several. `biome.json` is a tooling config outside the §5 tree.
3. **`typescript` pinned to 5.9.3** (latest stable 5.x). The registry's latest is 7.x (native toolchain); 5.x is the conservative, well-understood choice for the exact §2 strict flags. No spec pin exists for TS.
4. **`vitest` pinned to 4.1.12**, not latest 5.x: `@cloudflare/vitest-pool-workers@0.23.0` declares peer `vitest ^4.1.0`.
5. **`.npmrc` with `legacy-peer-deps=true`** (file outside the §5 tree): npm 10's arborist crashes on vitest's circular optional peer sets (`edgesOut` bug). The peers pool-workers actually needs (`@vitest/runner`, `@vitest/snapshot`) are direct deps of vitest at identical versions, so the tree is correct. `package-lock.json` is committed for reproducibility.
6. **Test-runtime-only compatibility date override.** pool-workers 0.23.0 bundles a workerd supporting at most `2026-08-22`, while §4 pins `wrangler.toml` to `2026-11-01`. `vitest.config.ts` sets `miniflare.compatibilityDate: "2026-08-22"` for tests only; `wrangler.toml` is untouched and deploy/dry-run use wrangler's newer workerd (≥ 2026-11-27). Fidelity gap is acknowledged; `nodejs_compat` behavior needed by §4 (`node:dns`) is unaffected.
7. **Upstream rename noted, not acted on:** `@cloudflare/vitest-pool-workers` is deprecated upstream in favor of `@cloudflare/vitest-plugin`. §4 pins the pool-workers name, so it stays. Migrating is a §4 substitution — awaiting explicit approval.
8. **`src/mcp/` not created** in Phase 0: §3 forbids scaffolding MCP before Phase 5; the §5 tree marks `mcp/server.ts` "Phase 5 only". It will be created in Phase 5.
9. **`public/index.html` not yet served**: no `[assets]` config added to `wrangler.toml` (no serving mechanism is specified for Phase 0). Wiring deferred; landing page contains no untrusted content.
10. **`test:security` script deferred to Phase 1**, when the first security tests exist (§15); adding it now would require a pass-with-no-tests escape hatch.
11. **Files outside the §5 tree** (all flagged): `AGENT.md`, `biome.json`, `.gitignore`, `.npmrc`, `.dev.vars.example` (§16 sanctions it), `package-lock.json`, `worker-configuration.d.ts` (generated by pinned wrangler), `tests/*/.gitkeep`.
