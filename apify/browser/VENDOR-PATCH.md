# Vendored OxiBrowser patch (S5.2) — WebSocket disable

## Provenance

- Upstream: https://github.com/project-oxi/oxibrowser @ `b6a591efb3f66eff0343dcb7bc460d0206a05388` (v0.28.0), MIT (`../UPSTREAM-LICENSE`).
- Vendored crates: `vendor/oxibrowser-core` (3.2 MB) and `vendor/oxibrowser-render` (112 KB, path dependency of core), copied verbatim at the pinned rev, then de-workspaced (manifests inlined from the upstream workspace: version/edition/license/authors/repository/rust-version literals and `[workspace.dependencies]` versions inlined; no other manifest changes).
- Wired via `[patch."https://github.com/project-oxi/oxibrowser"]` in `../Cargo.toml`. `Cargo.lock` pins the resolution.

## The patch (only intentional diffs vs upstream)

1. `oxibrowser-core/src/config.rs`
   - New field `pub disable_websocket: bool` (`#[serde(default)]`, default `false` = upstream behavior) on `BrowserConfig`, initialized `false` in `Default`.
2. `oxibrowser-core/src/js/runtime.rs`
   - `JsRuntimeConfig` gains `disable_websocket` (default `false`, copied in `From<&BrowserConfig>`).
   - `JsRuntime::with_config` + `js_thread_loop` + `create_context` thread the flag through (4 call sites).
   - WebSocket constructor registration (`register_global_callable("WebSocket", …)`) is skipped when the flag is set.
   - `settle_to_idle` is bounded by the attempt time budget instead of a fixed 200-pass cap. The fixed cap stopped chained fetch retry pages after about 100 requests (nondeterministic 126-vs-128 completion).
   - New `JsCommand::PumpPending` / `JsResponse::PendingCount` and `JsRuntime::pump_pending()`: drain due timers, fetch/XHR responses and microtasks once, then report how many asynchronous operations remain for the main frame (including pending timers).
   - `GetDocumentSnapshot` drains pending JS work and rejects a document whose DOM construction budget was exceeded (`JsResponse::Error` + latched atomic). `SetDocument`/`SetFrameDocument` reject budget-exceeded DOMs before running scripts. This prevents partial or empty DOMs being reported as success.
   - Timer drain is deadline-aware: each drain pops at most 256 due timers, checks the settle deadline before each callback, and requeues unprocessed due timers instead of dropping them. `PumpPending` uses a 50 ms drain slice so a timer storm cannot block a pump past the attempt deadline.
3. `oxibrowser-core/src/session.rs`
   - `Session::new` skips `set_ws_channel` and does not spawn the WebSocket bridge thread when the flag is set.
   - Fetch tasks own an RAII `InFlightGuard` from before spawn until task end, so cancellation, panic or early return cannot leak the in-flight counter. The manual decrements were removed.
   - New `Session::pump_pending()` forwards to the JS runtime.
   - `Session::dom_snapshot` maps a latched DOM-budget failure to `CoreError::JsRuntimeLimit` instead of returning `Ok(None)` (which the bridge reported as a partial success).
4. `oxibrowser-core/src/js/job_queue.rs`
   - New bounded due-timer pop (`pop_due_timers_bounded`) and `requeue_timers` helpers used by the deadline-aware drain in `runtime.rs`. The existing `pop_due_timers` API is unchanged.

No other vendored source changes. Diff against upstream is confined to these hunks (verify: `diff -r` against a fresh `b6a591ef` checkout excluding `Cargo.toml`).

## Why

Upstream JS WebSocket dials via tokio-tungstenite directly, bypassing the HTTP client (and therefore EdgeReader's enforcing proxy and upstream's own SSRF precheck). Boa resolves its intrinsic `WebSocket` constructor ahead of global-object replacements (probed), so JS-level stubs cannot reliably block native dials. The flag removes the constructor and the dialing thread entirely — the smallest enforceable boundary, upstream-shaped (serde-defaulted config field) and suitable to propose upstream.

## Rollback

Remove the `[patch.…]` section from `../Cargo.toml` and delete `vendor/`; the bridge then builds against pristine upstream at the same rev (bridge code sets `disable_websocket: true`, which exists only in the patched config — remove that field assignment too when rolling back).

## Upstream contribution status

Prepared here for review; **not submitted** (requires explicit owner authorization per repo policy). Proposed upstream PR: "Add `BrowserConfig::disable_websocket` to suppress WebSocket construction and bridging for hardened embeddings" with the same hunks + the bridge's fixture tests as acceptance evidence. Maintenance: re-vendor = re-copy pinned rev, re-apply the listed file diff, re-run `cargo test`/`clippy` and the TS security suite.
