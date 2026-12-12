# EdgeReader static Actor | Go/no-go

**Baseline:** `7497f0b21bde42441b0fbf8145146fdaf6d0a11d`
**Scope:** one repo, Node 24, static-only and unmetered. See the [implementation handoff](./README.md) for branch scope and fixture cases. Branch acceptance does not authorize merge, hosting, payment, Cloudflare deployment, or Apify publication.

## Already proven locally at baseline

- Workerd: lint, typecheck, full suite **247/247**, security subset **87/87**, and Wrangler dry-run passed. The suites overlap. No deployment was attempted.
- Node 24: pure-core typecheck and static processing passed in scratch. Existing orchestration does **not** pass an independent Node typecheck; D1 and stream types cross the boundary. Native fetch double-decompression and unmodified Brotli decoding were reproduced on benign fixtures.
- Real local Apify SDK 4.0.0: two datasets persisted ten byte-identical outcome rows each. Gzip dual-cap behavior, deflate, malformed compression, non-HTML, and direct/redirected robots decisions were exercised. Brotli codec mapping and redirect gating were **scratch-only**. Local billing simulation is separate evidence; it enables no metering.

## Verify on the proposed branches after activation

| Branch | GO only if the branch proves |
|---|---|
| **S1: Pure core / Worker preservation** | Independent strict Node typecheck, with no D1 or Worker types in the pure import graph. Same deterministic document output and existing Worker REST, MCP, snapshot authorization, expiry and cleanup behavior. No D1 migration or wire-format change. **Branch evidence (pending PR review):** all S1 checks exit 0 on `feature/s1-runtime-independent-core` from `83550db` — see [EVIDENCE](../EVIDENCE.md). |
| **S2: Raw Node transport** | Benign raw identity/gzip/deflate/Brotli decode exactly once. A fixture at the exact encoded and decoded byte caps passes; lowering either cap by one rejects it with the correct diagnostic. Malformed encoding and non-HTML fail cleanly; abort and cancellation release the socket/body. Worker defaults still pass. **Branch evidence (pending stacked PR review):** all S2 checks pass on `feature/s2-native-node-transport` from S1 head `f1620e0` — see [EVIDENCE](../EVIDENCE.md). Fixture-only; not a production connector. |
| **S3: Shared destination policy** | Allowed redirect succeeds; a denied or indeterminate destination is never requested. One policy checks the destination before requesting it, with fail-closed behavior and bounded robots/redirects. A Node production-capable connector requires verified connection-time enforcement; a fixture that substitutes the resolver does not establish it. **Branch evidence (pending stacked PR review):** policy-gate + pinning fixture checks pass on `feature/s3-shared-network-security` from S2 head `c8354ee` (zero-request denials, resolve-once/classify-all/dial-IP, TLS on) — see [EVIDENCE](../EVIDENCE.md). **S4: GO for local implementation only**; hosted arbitrary-URL use remains NO-GO pending S4+ review. |
| **S4: Unmetered static batch** | Node tests exercise the real local SDK with no credentials or cloud access. Exactly one structured outcome per input in stable order, repeatable stored output, and zero D1 calls, charge calls, browser paths or state-changing requests. Actor build context includes one copy of the core and produces a static-only image. **Branch evidence (pending stacked PR review):** local SDK + contracts + regressions pass on `feature/s4-static-apify-actor` from S3 head `6002fd2` — see [EVIDENCE](../EVIDENCE.md). **S4.1 fix branch:** CI run 48726763672 all lanes SUCCESS incl. Docker build + 256 MiB container run; measured optimizations + Actor 1 MiB profile fit the envelope in fixtures. **S5: NO-GO pending explicit owner approval of the 1 MiB Actor trade-off** (sole remaining gate). |
| **S5: Browser hybrid (task phase)** | Fixture-verified bridge/serialization/routing/container at 256+512 MiB, but upstream connection-time enforcement does not exist (precheck-only SSRF) → arbitrary-URL browser execution **NO-GO**; gate stays default-off/fixture-only. Owner approval of 1 MiB envelope recorded for S5; hybrid allocation (512 MiB recommended) is a separate owner decision. See [EVIDENCE](../EVIDENCE.md). |
| **S5.1: Browser network remediation** | In-bridge enforcing proxy (resolve-once/classify-all/dial-IP, GET/HEAD gate, CONNECT/TLS preserved) verified at the real boundary (pinned denial zero-dial, POST gate zero-hit, TLS, budgets); cgroup peaks 187 MiB at both 256/512 MiB (0 OOM). Residual: JS WebSocket bypasses proxy (boa intrinsic; sentinel-tested) → **hybrid arbitrary-URL: NO-GO**; **static: GO** (local validation). 256 MiB recommended for tested envelope (owner decision). |
| **S5.2: Complete containment** | WebSocket natively disabled via vendored minimal patch (zero fixture connections, acceptance test); HTTPS-internal request policy unenforceable without TLS interception (documented residual); shared classifier vectors enforced TS+Rust; static-only image verified; cgroup peaks 187 MiB both limits. **Static: GO. Fixture hybrid: GO. Arbitrary-URL hybrid: NO-GO.** |

**Commands and expected outcomes.** Run from the isolated checkout; record the full SHA, exit statuses, and any skipped gate. Commands referencing `apify/` apply once S4 adds those scripts.

```sh
git rev-parse HEAD && git diff --check
npm ci
npm run lint
npm run typecheck
npm test
npm run test:security
npm run dry-run
npm --prefix apify ci
npm --prefix apify run typecheck
npm --prefix apify test
npm --prefix apify run build
docker build -f apify/Dockerfile .
```

All applicable commands must exit 0. Every baseline regression must still pass; new assertions may increase counts. Dry-run must bundle without deploying. The Docker build is local and credential-free; if unavailable, mark it unverified. **Never run `npm run quickstart` as verification**: it deploys and applies remote migrations.

## PR and rollback

- Keep each S1–S4 diff independently reviewable and revertible. Include target SHA, local/CI receipts, new fixture results and remaining blockers. No merge on passing tests alone.
- Preserve the prior Worker entry point, D1 schema, API and token contracts; keep the new Actor disabled by default until an authorized release. Before a release, record the last known-good Worker version and Actor build. If separately authorized, roll back to those versions or disable the new path. A Worker rollback does not undo database migrations.
- **No-go for hosting** if the Node connection-time policy, image build, or authorized private deployment acceptance is missing. **No-go for billing or browser** in S1–S4 regardless of local proof. No hosted, production, performance, or commercial claim follows from these branch checks.
