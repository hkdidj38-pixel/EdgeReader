# Static Actor cost model (S6-A, proposal — not approved pricing)

Sources (official Apify docs, fetched 2026-12-11): *Pay-per-event pricing model*, *Actor pricing and costs*, *Compute units* (docs.apify.com). Prices may change; re-verify before publication.

## Platform unit economics (verified from docs)

- Compute unit (CU) = GB × hours. 256 MiB = 0.25 GB → 0.25 CU per run-hour.
- CU price: FREE/BRONZE $0.20, SILVER $0.16, GOLD $0.13. Dataset writes $0.005/1,000 (BRONZE). External data transfer $0.20/GB (BRONZE).
- Developer profit = `0.8 × revenue − platform costs` (paid-plan users only; free-plan usage excluded from both revenue and cost).
- Synthetic events: `apify-actor-start` $0.00005/start at ≤1 GB (Apify covers first 5 s compute); `apify-default-dataset-item` charges per default-dataset item unless removed.

## Measured consumption inputs (local, this repo)

- Static processing latency (in-process, excl. network): medium page p50 ≈13 ms, large ≈39 ms, near-cap (1 MiB) ≈185–202 ms (`npm run bench:memory`, tuned, batch 100 cap1m p50 185 ms). Hosted per-URL time is dominated by network fetch; scenarios below therefore parameterize fetch+process time per URL.
- Memory: 256 MiB profile; measured peaks ≤178 MiB (S4.1/S5.2 benchmarks).

## Scenarios (BRONZE prices; startup ≈2 s/run amortized in per-URL time)

Assumptions per URL: low = 0.15 s, 10 KB transferred; typical = 0.6 s, 50 KB; high = 2.0 s, 500 KB.

| Volume | Scenario | Compute $ | Writes $ | Transfer $ | Platform total $ |
|---|---|---:|---:|---:|---:|
| 100 | low | 0.001 | 0.0005 | 0.0002 | ~0.002 |
| 100 | typical | 0.003 | 0.0005 | 0.001 | ~0.005 |
| 100 | high | 0.010 | 0.0005 | 0.010 | ~0.021 |
| 1,000 | low | 0.008 | 0.005 | 0.002 | ~0.015 |
| 1,000 | typical | 0.033 | 0.005 | 0.010 | ~0.048 |
| 1,000 | high | 0.100 | 0.005 | 0.100 | ~0.205 |
| 10,000 | typical | 0.33 | 0.05 | 0.10 | ~0.48 |
| 100,000 | typical | 3.3 | 0.50 | 1.0 | ~4.8 |

(Compute = 0.25 GB × hours × $0.20/CU; rounding to 2–3 sig figs.)

## Proposed event model (single primary event)

- **Primary event `page-extracted`**: charged once per item with `status:"ok"` actually written to the dataset, via `pushData(item, "page-extracted")` (SDK charges + writes; `ChargeResult` inspected — stop run when `eventChargeLimitReached`).
- **Error items**: written without the event (no charge) — policy denies and invalid inputs cost ~nothing; fetched-but-failed items (timeout/oversize) are absorbed by margin. Revisit if hosted data shows error paths dominate cost.
- **Synthetic events**: keep `apify-actor-start` at default ($0.00005; first-5 s free compute). Remove `apify-default-dataset-item` to avoid double-charging per result.
- **Limits**: honor `ACTOR_MAX_TOTAL_CHARGE_USD`; floor ≈ $0.01 (`minimalMaxTotalChargeUsd` covers start + ~10 results). Charge as work completes (per item), never batch-at-end.
- **Idempotency/crash**: SDK-managed idempotency keys per docs; no exactly-once claim across process crashes — a restarted run re-executes the whole batch (no resume state in v1). Duplicate-charge prevention relies on platform/SDK semantics, unverified hosted.

## Indicative pricing math (not a price decision)

At $0.001 per `page-extracted` (=$1.00 per 1,000 ok pages): revenue per 1,000 ok ≈ $1.00 (before tier discounts), developer share 80% = $0.80; platform cost ≈ $0.015 (low) / $0.048 (typical) / $0.205 (high) per 1,000 → gross contribution ≈ $0.79 / $0.75 / $0.60 per 1,000 before storage/other fees and free-tier exclusion. Break-even ≈ $0.00003–0.00026/result across scenarios — i.e. cost coverage is not the pricing constraint at this scale; price should be set by market value and owner policy. **No final price is set by this document.**

## Pending verification before publication (Phase 6/7)

Hosted CU consumption per run (Console), dataset-write and transfer metering on real runs, discount-tier pricing behavior, synthetic-event defaults for a new Actor, charge-limit behavior, and pause/abort semantics — none verified locally; do not publish pricing until a private hosted validation run measures them.
