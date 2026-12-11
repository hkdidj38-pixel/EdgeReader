# EdgeReader engineering status

Baseline: [7497f0b21bde42441b0fbf8145146fdaf6d0a11d](https://github.com/hkdidj38-pixel/EdgeReader/commit/7497f0b21bde42441b0fbf8145146fdaf6d0a11d). Pre-activation, documentation and experiments only.

| Area | Evidence status | Production implementation |
|---|---|---|
| Existing static Worker | Current npm baseline, workerd suites, and bundle dry run passed | Existing code only; no live deployment verified here |
| Shared native Node core | S1 extraction on branch `feature/s1-runtime-independent-core` (base `83550db8c06ebd6495b7c7224affa95c1eb1b2ae`, code commit `6a3f35df06f0f415f7174d195191f1236ad4a426`): strict Node-only typecheck and native Node execution pass; deterministic goldens byte-identical to pre-extraction pipeline. See [EVIDENCE](EVIDENCE.md). Pending PR review; not merged | Worker entry still depends on Worker/D1 by design; `src/core/document.ts` is the pure core |
| Native Node transport (S2) | Stacked branch `feature/s2-native-node-transport` on S1 PR #14 (base `f1620e01083cdaa4db7bc276e3975f75c6e71749`, code commit `2f668cc6857f4bc1d7da5d14b162f9ff21222753`): 25 localhost fixture checks pass (raw identity/gzip/deflate/Brotli, exact/minus-one dual caps, corrupt/unsupported rejection, cancellation/timeout socket release); Worker suites unchanged. See [EVIDENCE](EVIDENCE.md). Pending stacked draft PR review | `apify/src/node-http-transport.ts` is fixture-only; no production connection-time enforcement until S3 |
| Commercial static batch | Ten repeatable local dataset outputs; raw-response transport and policy shim tested in scratch | Actor and shims not implemented in repository |
| Billing | Local SDK acceptance tests, including recovery and an explicit zero-budget guard | Unmetered first branch; hosted receipt/tenant behavior unverified |
| OxiBrowser Linux | Pinned debug and optimized builds completed; local output experiments recorded | No browser runtime in EdgeReader |
| Browser output and network | Stock HTML failed one hydrated case; direct library serializer passed controlled cases | Browser fallback disabled; bounded memory and hosted enforcement are open |
| Release | No merge, deploy, publication, or paid activation performed | Separate user authorization required |

After explicit owner activation, the first implementation lane is pure core extraction and D1 compatibility, then the static transport/policy, then local unmetered Actor packaging and dataset tests. Browser and billing are independent gates. Update this record when a verified artifact or architectural decision changes.

**S1 update (2026-12-11):** pure core extraction implemented on the isolated branch above and left at the draft-PR review boundary — no merge, deploy, or publication. S2 readiness: GO to start (raw Node transport is the next dependency-ordered lane); S2–S6 remain unimplemented. Rollback: revert the S1 commits on the branch; Worker bundle, D1 schema/migrations, and token contracts are unchanged.

**S2 update (2026-12-11):** S1 gate verified (PR #14 open draft, CI green, head `f1620e0`, unmerged), so S2 is stacked on the S1 branch targeting it. Raw Node transport implemented and fixture-verified locally; left at the stacked draft-PR review boundary — no merge, deploy, or publication. S3 readiness: GO to start (shared destination policy + connection-time enforcement design is S3's gate; the Node adapter must not take arbitrary URLs before it). Rollback: revert the S2 commits on the stacked branch; the Worker transport path and bundle semantics are preserved by the default `fetchFn` route.
