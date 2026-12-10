# EdgeReader Hybrid: local acceptance experiments

**Scope:** draft engineering evidence, not the application, a deployable Actor, or security sign-off. The baseline is EdgeReader `7497f0b21bde42441b0fbf8145146fdaf6d0a11d`; the local SDK is Apify `4.0.0` / client `3.0.0`. No credentials, paid billing, deployment instructions, request probes, or actual browser executable are included.

## Reproduce static and billing acceptance

Use Linux with Node 24 (verified on 24.22.3) and npm. Install immutable dependencies first; this may reach the npm registry. From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix docs/engineering/experiments ci --ignore-scripts --no-audit --no-fund
sh docs/engineering/experiments/run-local.sh
```

The runner defaults to the checkout containing these docs. If checking exact baseline behavior separately from the documentation branch, set `EDGEREADER_BASELINE_DIR` to a disposable baseline checkout that already has its locked dependencies installed. The runner creates isolated temporary home, storage and ledger paths and clears inherited environment variables for both Node processes. Fixture execution needs no remote service, including Apify. Leave `APIFY_IS_AT_HOME` unset: the released SDK's public `Actor.isAtHome()` treats any nonempty value (including `0` or `false`) as true.

- **Static:** The real baseline URL classifier and document processor receive three inline fixtures. No network requests or browser execution occur. The local SDK writes and reads back `success`, `blocked` and `failed` in order; tests check title, extracted Markdown and the action map. The case marked failed is simulated missing input. URLs are fixture labels, not fetched targets.
- **Billing:** The local pay-per-event simulator verifies explicit zero-budget denial, reservation for uncertain operations, output retry without another charge, and publication only after a positive local match for uncertain charge acknowledgement. It also verifies recovery from lost output acknowledgement and no-op replay once published. The simulator should record three charge invocations, three simulated ledger rows and three dataset rows. This fixture uses one sequential writer and reloads a local file; it demonstrates neither concurrency safety nor cross-process crash recovery. Its local charging log is a testing oracle, not a hosted receipt mechanism. Nothing is actually charged.

Verified from a disposable archive at the baseline: both lockfile installs exited 0, then the runner exited 0 on Node 24.22.3. The static fixtures wrote three expected outcome rows; the billing assertions observed three simulated charges and three output rows.

Neither test exercises hosted Apify identity, per-call pricing, customer isolation, network enforcement or a packaged Actor image.

## Recorded browser benchmark (summary only)

[`benchmark-debug-summary.json`](benchmark-debug-summary.json) is curated aggregate output from an earlier owned-fixture matrix. OxiBrowser v0.28.0 was compiled at `b6a591efb3f66eff0343dcb7bc460d0206a05388` for Linux debug. The Node coordinator initialized the local SDK. Four fixture classes were attempted 25 times each. The original benchmark measured subprocess CPU and peak RSS, sampled concurrent Node-plus-browser RSS, and reported nearest-rank latency quantiles. This documentation intentionally omits the browser runner and fixture-only execution options.

- **75/100** attempts succeeded; all 25 largest-fixture attempts reached the internal timeout.
- Successful hydration p50/p95/p99: **767.5 / 1245.2 / 1443.5 ms**. All-attempt p95: **5338.4 ms**.
- Maximum sampled concurrent Node + browser RSS across attempts: **208604 KiB**. This is not the same as container memory accounting.
- A **250 ms** supervisor deadline completed at **279.5 ms**, with no surviving process group in that observation.

These are local debug measurements, not optimized results, hosted Apify memory proof, throughput, or evidence that the browser security gate is met. Browser mode stays off until that gate is verified separately.
