# Gate 1 final stabilization — supply-chain findings, remediation, and verification register

**Record date:** 2026-12-25 UTC
**Repository:** `https://github.com/hkdidj38-pixel/EdgeReader`, PR #50 (draft, branch `arena/ca2fbd57-edgereader`)
**Reference `main`:** `e712c64d004e303839c1d958663bbc2406cc309e` (verified by commit query on 2026-12-25; identical to the PR base and the directive reference)
**Stabilization pass input head:** `7c619ef434e77103780fa95a4e0dae5e13ac45ef` (the head referenced by the directive)
**Scope:** complete the remaining Gate 1 verification and supply-chain security requirements only. No redesign of the completed K-02/K-03 implementation; no merge, deploy, or exception additions.

## 1. Baseline verification (VERIFIED_CI / VERIFIED_SOURCE)

- `main` = `e712c64d004e303839c1d958663bbc2406cc309e` (merge of PR #49, 2026-12-17); PR #50 merge-base equals this SHA.
- PR #50 input head = `7c619ef434e77103780fa95a4e0dae5e13ac45ef`; draft state intact; no merge performed. This pass added commits on the branch (no force push, no history rewrite).
- Check runs on the input head (19 total): `static image scan` and `hybrid image scan` **failed** ("Enforce image vulnerability policy", run 51769583384, jobs 160043484374 / 160043484933); `Codacy Static Code Analysis` **action_required** (check 160043865260); all other required checks (Static Apify Actor ×2, Actor container build ×2, Node API and security ×2, Document core ×2, CodeQL, SonarCloud ×2, Dependency review, Dependency SBOM, Rust dependency audit and SBOM) **success**.
- The PR diff did not touch `apify/Dockerfile`, `apify/Dockerfile.hybrid`, `apify/package-lock.json`, root `package-lock.json`, or `security/vulnerability-exceptions.json` before this pass (verified via `git log main..HEAD -- <paths>`; empty). The image-scan failures were therefore vulnerability-database drift against unchanged inputs, not regressions introduced by the K-02/K-03 change set.
- `security/vulnerability-exceptions.json` is the empty list `[]`: every HIGH/CRITICAL Trivy finding is unaccepted by policy (`scripts/check-image-vulnerabilities.py`).

## 2. Trivy scan reproduction (VERIFIED_RUNTIME)

The CI job log lines could not be retrieved from this environment (job-log API requires authorization; the web log view is truncated), so both scans were reproduced with the exact CI scanner configuration:

- Scanner: Trivy **0.70.0** (the default version installed by the pinned `aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25`), vulnerability DB v2 updated 2026-12-25T07:10Z — the same DB generation the failing CI runs (2026-12-25T10:20Z) used.
- Static profile (base layers of `apify/Dockerfile` runtime stages): `trivy image --scanners vuln --format json node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f`.
- Hybrid profile: the same base scan plus the runtime `apk add` package set at build-time repository versions (fontconfig 2.18.4-r0, freetype 2.14.3-r0, libpng 1.6.59-r0, brotli-libs 1.2.1-r0, libstdc++ 15.2.0-r9; versions read from the Alpine v3.25 `APKINDEX`), scanned by `trivy rootfs` over the base image's real `/lib/apk/db/installed` plus correctly-formed entries for the added packages.
- Application layer: `trivy fs --scanners vuln apify/package-lock.json` (the `/app/node_modules` production tree installed by `npm ci --omit=dev`).
- npm-bundled packages inside the base image (`/usr/local/lib/node_modules/npm`) were also scanned for completeness; both final runtime stages delete that tree (`rm -rf /usr/local/lib/node_modules/npm`), so those findings never reach the scanned images.

### 2.1 Findings register — HIGH/CRITICAL (what the policy step sees)

| # | CVE | Sev | Package | Installed | Fixed in | Present in | Reachable in EdgeReader? | Disposition |
|---|---|---|---|---|---|---|---|---|
| S-01 | CVE-2026-124747 | HIGH | busybox / busybox-binsh / ssl_client | 1.38.0-r9 | 1.38.0-r12 (repo serves r13) | base image layers (both profiles) | No — heap overflow in busybox `wget` FTP resume; the Node/bridge runtime never invokes busybox wget. Policy blocks any HIGH regardless | **REMEDIATED in this pass** (Dockerfile apk refresh) |
| S-02 | CVE-2026-145164 | HIGH | domutils | 3.2.2 | 4.1.0 (major; no 3.x patch exists) | `/app/node_modules` via cheerio 1.2.0 (`domutils ^3.2.2`) | Yes — parses untrusted HTML in the static pipeline; memory-exhaustion class | **OPEN — owner decision** (major upgrade chain or documented exception) |
| S-03 | CVE-2026-145165 | HIGH | domutils | 3.2.2 | 4.1.0 (major) | same | Yes — inefficient-algorithm class on untrusted DOM | **OPEN — owner decision** (same decision as S-02) |
| S-04 | CVE-2026-133245 | HIGH | parse5 | 7.3.0 | 8.1.1 (major; no 7.x patch exists) | `/app/node_modules` via cheerio 1.2.0 (`parse5 ^7.3.0`) | Yes — parses untrusted HTML; DoS via malformed Unicode surrogate input | **OPEN — owner decision** (same decision as S-02) |
| S-05 | CVE-2026-127109 | HIGH | promzard | 3.0.1 | none | base image npm tree only — removed from both final images | No (not present at runtime) | No action; recorded for completeness |
| S-06 | CVE-2026-140118…140252 (21 IDs) | HIGH | tar | 7.5.22 | 8.0.0 / 7.5.24 (one) | base image npm tree only — removed from both final images | No (not present at runtime) | No action; recorded for completeness |

Reproduction notes: the npm-registry version lists were queried on 2026-12-25 — domutils 3.2.2 is the newest 3.x and parse5 7.3.0 the newest 7.x, so **no compatible (same-major) patched versions exist** for S-02/S-03/S-04. The hybrid `apk add` set contributes **zero** HIGH/CRITICAL findings at current repository versions. The enforcement script prints one JSON line per finding; the expected CI output after this pass's fix is exactly the three S-02/S-03/S-04 rows (domutils ×2, parse5 ×1) per profile, with `exception: false`.

### 2.2 Base-image digests (VERIFIED_SOURCE)

| Image | Digest (pinned in `apify/Dockerfile`) | Role | Upstream state on 2026-12-25 |
|---|---|---|---|
| `node:24-alpine` | `sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f` | builder + both runtime stages | the `node:24-alpine` and `node:24-alpine3.25` tags still resolve to this digest (registry manifest query) — upstream has NOT republished the tag with the busybox fix, so digest re-pinning is not an available remediation |
| `rust:1.96-alpine` | `sha256:a41f7740f8b45d45795624eec13a8b42263cc700f19f7e4e86e04d3dda08a479` | Rust builder stage only (never in final images; not scanned) | unchanged upstream |

## 3. Applied remediation (this pass)

1. **CVE-2026-124747 (S-01) — busybox refresh in both runtime stages** (commit `f9caad0`). `apify/Dockerfile` adds `RUN apk add --no-cache busybox busybox-binsh ssl_client` to `runtime-static` and extends the `runtime-hybrid` `apk add` line with the same three packages. The pinned base digest is preserved (Node.js 24 and the pinned OxiBrowser revision are untouched); the busybox-origin packages upgrade from 1.38.0-r9 to the current repository build (≥ 1.38.0-r12). `apify/Dockerfile.hybrid` regenerated with `scripts/sync-hybrid-dockerfile.mjs` (check passes). `scripts/check-static-release.mjs` passes (static stage still installs no fontconfig, no browser binary, no hybrid entrypoint).
2. **Codacy critical finding — redirect fixture taint elimination** (commit `0b24eba`). `apify/tests/browser-security.test.ts` defines `REDIRECT_BUDGET_CHAIN`, a fixed 30-entry table of redirect targets; the `/redirect-budget/` handler now writes a 302 `Location` only from that table (request-derived data never reaches the header). Observable fixture behavior for the G1-07 redirect-budget test is unchanged (valid hops 0–29 redirect to the same next targets; hop ≥ 30 and non-integer hops return the `redirect-limit-not-enforced` body). No assertion is weakened; the suite still registers 26 tests locally.
3. **Codacy high finding — dynamic-path validation** (commit `5a71d7f`). `scripts/assert-browser-security-results.mjs` validates the report argument (non-empty, no null bytes, no `..` traversal, `.json` suffix) before the dynamic `readFileSync`. The zero-skip floor of 26 and all assertions are unchanged; behavioral check: valid report accepted (26/26), traversal and non-.json paths rejected.
4. **Tested-binary digest recording — BLOCKED by integration permission, prepared content recorded.** A verify-lane step was prepared to emit the sha256 of the exact release binary the actor lane builds and executes (as a `CI-EVIDENCE` annotation and in the actor-lane evidence artifact). Pushing it was **refused by the GitHub API** (403 "refusing to allow a GitHub App to create or update workflow `.github/workflows/verify.yml` without `workflows` permission"): this integration cannot modify workflow files, and no scope expansion was attempted. The prepared step is recorded here verbatim for the owner to apply (or to grant the App `workflows` write permission and re-request):

   ```yaml
   # Record the digest of the exact release binary the actor lane built
   # and executed (evidence for the Gate 1 finding register).
   - name: Record tested bridge binary digest
     if: always()
     run: |
       BINARY="${{ github.workspace }}/apify/browser/target/release/edgereader-browser"
       if [ ! -x "$BINARY" ]; then
         echo "bridge binary absent; no digest recorded"
         exit 1
       fi
       sha256sum "$BINARY" | tee bridge-binary-digest.log
       DIGEST="$(sha256sum "$BINARY" | cut -d' ' -f1)"
       echo "::notice title=CI-EVIDENCE bridge binary digest::edgereader-browser sha256:${DIGEST} (commit ${{ github.sha }})"
   ```

   …inserted after the "Actor tests (real bridge binary…)" step, plus `bridge-binary-digest.log` in the actor-lane evidence artifact path list. Until the owner applies it, the tested-binary digest remains unrecorded: the binary is built and executed inside the same CI run for the exact commit (the accepted source-to-binary correspondence), and no digest value is claimed.

## 4. Trusted local HTTPS fixture feasibility (investigation, PROPOSED)

The previous record's deviation (no reused-HTTPS-tunnel fixture without weakening TLS verification) was re-investigated against the pinned HTTP stack:

- wreq 6.0.0-rc.29 (the crate actually locked for the vendored OxiBrowser `HttpClient`) validates TLS against Mozilla roots embedded via the `webpki-roots` feature by default (crate source: `src/lib.rs` "By default, wreq uses Mozilla's root certificates through the webpki-roots crate"; `src/tls/conn/ext.rs` builds `CertStore::from_der_certs(webpki_root_certs::TLS_SERVER_ROOT_CERTS)`).
- The builder exposes `tls_cert_store(store: CertStore)` (`src/client.rs`, "specify a custom verify certificate store") in addition to `tls_cert_verification(bool)`. A custom store **replaces** the root set while verification remains fully enabled — `accept_invalid_certs: false` semantics are preserved.

**Verdict: feasible with a bounded, additive change.** A trusted local HTTPS fixture would (a) generate a test-only CA at test time, (b) serve the HTTPS fixture with a CA-signed certificate, and (c) configure the vendored client with `tls_cert_store` = webpki roots + test CA. No `tls_cert_verification(false)`, no self-signed acceptance; the existing self-signed-rejection test remains as the control. Implementation prerequisites: a new vendored-patch surface (the currently maintained vendored delta is only the WebSocket-disable change) and a new trust-store input to the bridge — both security-relevant changes requiring owner approval before implementation. Not implemented in this pass; recorded as PROPOSED with the exact API citations above.

## 5. Remaining blockers and minimum corrective actions

1. **S-02/S-03/S-04 (domutils 3.2.2, parse5 7.3.0)** — the only post-fix HIGH findings in both image scans. Both are reachable (untrusted HTML parsing) and have no same-major patched versions. Minimum corrective actions, either of which needs owner approval:
   - upgrade the cheerio parser chain to majors (domutils 4.1.0+, parse5 8.1.1+; requires a cheerio major or `npm overrides` breaking cheerio's declared ranges) — a major dependency upgrade, explicitly out of this authorization; or
   - add owner-approved entries to `security/vulnerability-exceptions.json` (the schema requires profile, id, package, version, reason, reference, expiry) — exception addition is forbidden without approval.
   Until one is chosen, both image scans correctly remain failing with exactly these three findings. No finding is suppressed or concealed.
2. **Tested-binary digest recording** — blocked by the integration's lack of `workflows` write permission (§3.4); the prepared step YAML is recorded there for the owner to apply.
3. **Codacy gate state** — the two identified findings were remediated at the source level in this pass; whether the Codacy engine clears the patterns is only provable by the Codacy run on the new head (third-party service; not GitHub-hosted CI). If a pattern still fires on the remediated code, the owner dispositions it in the Codacy UI with the justifications recorded here.
4. **Hosted qualification (Gate 8)** — unchanged, out of scope.

## 6. Evidence classes

- VERIFIED_CI: check-run states for head `7c619ef` (§1); final-head results recorded in the PR conversation.
- VERIFIED_SOURCE: Dockerfile digests, lockfile dependency ranges, npm-registry version lists, Alpine v3.25 APKINDEX versions, wreq crate source, PR diff scope.
- VERIFIED_RUNTIME (local reproduction with the CI scanner version and DB): all Trivy scans in §2.
- PROPOSED: the trusted local HTTPS fixture design (§4).
- BLOCKED: the tested-binary digest recording (§3.4 — integration cannot write workflow files).
- UNVERIFIED: the raw CI job-log JSON lines for the failing scans (not retrievable from this environment; reproduced instead).
