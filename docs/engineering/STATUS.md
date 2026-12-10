# EdgeReader engineering status

Baseline: [7497f0b21bde42441b0fbf8145146fdaf6d0a11d](https://github.com/hkdidj38-pixel/EdgeReader/commit/7497f0b21bde42441b0fbf8145146fdaf6d0a11d). Pre-activation, documentation and experiments only.

| Area | Evidence status | Production implementation |
|---|---|---|
| Existing static Worker | Current npm baseline, workerd suites, and bundle dry run passed | Existing code only; no live deployment verified here |
| Shared native Node core | Pure extraction passed strict native Node-only typecheck and disposable bundled tests | Current application entry still depends on Worker/D1 |
| Commercial static batch | Ten repeatable local dataset outputs; raw-response transport and policy shim tested in scratch | Actor and shims not implemented in repository |
| Billing | Local SDK acceptance tests, including recovery and an explicit zero-budget guard | Unmetered first branch; hosted receipt/tenant behavior unverified |
| OxiBrowser Linux | Pinned debug and optimized builds completed; local output experiments recorded | No browser runtime in EdgeReader |
| Browser output and network | Stock HTML failed one hydrated case; direct library serializer passed controlled cases | Browser fallback disabled; bounded memory and hosted enforcement are open |
| Release | No merge, deploy, publication, or paid activation performed | Separate user authorization required |

After explicit owner activation, the first implementation lane is pure core extraction and D1 compatibility, then the static transport/policy, then local unmetered Actor packaging and dataset tests. Browser and billing are independent gates. Update this record when a verified artifact or architectural decision changes.
