# Addendum to apify/browser/VENDOR-PATCH.md (apply on activation, doc-only)

Cycle-3: DOM construction budget in oxibrowser-render (DomBudget counters
in RenderDocument create/append/insert/set_attribute, pre-parse estimate,
NoFetchNetProvider), BrowserConfig dom_max_* threading, JsRuntime
dom_budget_exceeded latch + Session gates, vendored solver unchanged else.
Cycle-3: defer_window_globals (skip empty-URL create-time window globals).
Cycle-4: RequestPolicy trait in network/client.rs (HttpClient mediation +
redirect hops, cookie provider detached under policy), proxy request cap
is bridge-side (no vendor change), saturating DOM counters, Frame/Page
budget threading (from_html_with_budget).
Cycle-5: robots snapshot evaluation is BRIDGE-side (src/main.rs) — no
vendor change. No new vendor patches in cycle-5 Rust core.
Rollback for all: remove [patch] section + vendor/ and bridge config
fields (dom_*, defer_window_globals, request_policy) to restore pristine
upstream at the pinned rev (bridge then needs disable_websocket line removed too).
