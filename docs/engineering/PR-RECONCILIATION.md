# Open pull request review

Reviewed the open pull request list on 2026-12-17. No pull requests were closed
or merged as part of this review.

| PR | Disposition |
| --- | --- |
| 49 | Current stabilization candidate. |
| 48 | README badge only. Independent of the runtime changes. |
| 47, 46, 45, 44, 43, 42 | Separate Node type, Hono, Vitest, MCP and Biome upgrades. Leave for independent review. |
| 41, 40 | GitHub Actions version upgrades. Leave for independent review. |
| 39 | Rust dependency patch. Leave for independent review. |
| 37 | Dependency scheduling and hosted validation notes. Hosted validation remains pending. Reconcile its candidate SHA before use. |
| 35 | Older cleanup. Current lifecycle and SQLite tests cover the relevant behavior. Current guidance replaces the older documentation. |
| 30 | Historical browser research. Selected findings and raw benchmark results are preserved under `experiments/pr30/`. |
| 28 | POST replay regression. The current `tests/integration/lifecycle.test.ts` covers mismatch, one successful use and replay denial. |

The dependency upgrades and optional repository badge are outside the
stabilization scope. Review them separately.
