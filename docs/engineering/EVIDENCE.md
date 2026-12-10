# Verification and experimental evidence

## Verified repository baseline

Commit `7497f0b21bde42441b0fbf8145146fdaf6d0a11d`, Linux x86_64, Node **24.22.3**, npm **11.21.3**, Wrangler **4.169.1**. [CodeQL run](https://github.com/hkdidj38-pixel/EdgeReader/actions/runs/48481587469) succeeded; local checks are distinct.

| Local command | Exit | Observation |
|---|---:|---|
| `npm ci --ignore-scripts --no-audit --no-fund` | 0 | Locked install, 187 dependencies |
| `npm run lint` | 0 | 64 files checked |
| `npm run typecheck` | 0 | Existing Worker type environment |
| `npm test` | 0 | 247/247 tests across 26 files |
| `npm run test:security` | 0 | 87/87 across 8 files; subset of the full suite |
| `npm run dry-run` | 0 | Local bundle 1,670.43 KiB, 334.91 KiB gzip |

The workerd suite emitted a cancellation diagnostic despite its successful exit. These checks do not certify a hosted service. Quickstart was intentionally skipped because it deploys and applies remote migrations. The repository scripts and locked versions are in [package.json](../../package.json) and [package-lock.json](../../package-lock.json).

## Experimental static and billing behavior

- Pure core typechecked with Node 24 and Web types. Existing orchestration does not: [configuration](../../src/config.ts) and [snapshot storage](../../src/storage/snapshots.ts) use Worker D1, and the current fetch pipeline includes a stream type mismatch on the Node-only lane.
- With a disposable raw Node transport and SDK **4.0.0** / client **3.0.0**, two local dataset runs each wrote ten byte-identical corresponding rows. Gzip passed at 181 encoded / 650 decoded bytes; either cap minus one failed. Deflate passed; corrupt compression and non-HTML were rejected. Raw transport kept encoded byte accounting separate from decoded bytes. Brotli passed only with a scratch codec translation. The redirect-policy check was scratch-only; allowed navigation passed and refused paths received no fixture request. None of those adapter changes is in the product.
- With the released SDK's local pay-per-event simulator, a scratch guard rejected an explicit zero budget. After synthetic ambiguous acknowledgments and output failures, recovery finished with three simulated charges and three output rows. The check exercised one sequential writer and used the local simulation log as its oracle. No real charge or hosted receipt semantics were tested.

## Experimental rendering behavior

OxiBrowser **v0.28.0**, Rust **1.96.0**, pinned upstream commit [b6a591e](https://github.com/project-oxi/oxibrowser/tree/b6a591efb3f66eff0343dcb7bc460d0206a05388). Standard CLI cached HTML and CDP outer HTML did not represent one live hydrated fixture. A direct public Rust library probe using [the session snapshot](https://github.com/project-oxi/oxibrowser/blob/v0.28.0/crates/oxibrowser-core/src/session.rs) and [the upstream serializer](https://github.com/project-oxi/oxibrowser/blob/v0.28.0/crates/oxibrowser-core/src/js/dom_serializer.rs) emitted hydrated HTML from the owned redirect and async-script case. Subsequent cases tested deep Unicode DOM, malformed markup and typed readiness failure. This is library feasibility, not a shipped CLI normalization, hosted network guarantee, full encoding matrix, or production memory bound.
