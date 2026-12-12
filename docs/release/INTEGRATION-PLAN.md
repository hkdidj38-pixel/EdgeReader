# Stacked PR integration plan (S6-A)

Current stack (all OPEN drafts, linear ancestry, verified 2026-12-11):

```
main (83550db)
 └ #14 S1 core            f1620e0  CLEAN
    └ #15 S2 transport    c8354ee  CLEAN
       └ #16 S3 policy    6002fd2  CLEAN
          └ #17 S4 Actor  9eccf3e  CI red (pre-S4.1 state — see step 4)
             └ #18 S4.1   aad2977  CLEAN
                └ #19 S5  8dc10f0  CLEAN
                   └ #20 S5.1 2954f1c CLEAN
                      └ #21 S5.2 bc54827 CLEAN (code head)
                         └ S6-A (this branch)
```

## Recommended merge order (bottom-up, retarget after each merge)

1. Merge **#14** → `main`. Retarget #15 to `main`; CI reruns on the rebased head.
2. Merge **#15**, retarget #16 → `main`, merge. Merge **#16**.
3. **#17 needs the S4.1 fixes folded in before it can go green** (its head predates the clean-environment fixes that live in #18). Recommended: fast-forward #17's branch with #18's fix commits (cherry-pick `58023af`-era S4.1 changes or merge `fix/s4-actor-memory-and-container` into `feature/s4-static-apify-actor`), rerun CI to green, then merge #17 and close/replace #18 with an empty diff (or merge #18 immediately after retargeting — it will contain only the already-merged delta and should be closed as superseded once its changes land via the fold). Alternative accepted path: merge #18 into #17's branch locally (`git merge fix/s4-actor-memory-and-container`), push, verify green, merge #17, retarget #18→`main` and close it as merged-by-fold.
4. Merge **#19**, retarget #20 → `main`, merge. Merge **#20**, retarget #21 → `main`, merge.
5. Retarget S6-A → `main`, rerun full CI, merge.

## Static release cut point

The static Actor does **not** depend on browser-specific changes (#19–#21) functionally: the `runtime-static` image excludes the bridge binary and gate. The simplest safe commercial cut is therefore **after step 3** (post-#18 main): tag/release from that mainline state (static Actor + memory optimizations + CI fixes), with #19–#21 merging afterwards independently. S6-A's own diff (docs, release check, gate hardening) applies on the full stack; if cutting from post-#18 main, cherry-pick its non-browser files (release docs, `check-static-release`, actor.json/schema fixes, CI static lane) — the adapter `existsSync` hardening is browser-path-only and can ride with #19+.

## S6.1 integration candidate (executed)

Branch `integration/static-release-candidate-v0.1` from `aad2977` (post-#18 state) implements strategy B above: static closure only (PRs #14–#18 ancestry) + S6-A release artifacts + classifier vectors + `runtime-static` stage. Browser PRs #19–#21 are excluded from the candidate tree (no `apify/browser/`, no adapter/hybrid code, no Rust CI steps) and remain independently mergeable afterwards. PR #17's red CI is resolved *within* this candidate by construction (it starts from the post-fix #18 tree; no intermediate failing state is proposed for merge — see step 4 fold-in for the stacked-PR path if reviewers prefer preserving PR granularity).

## Rollback points

- Each PR is independently revertible; the stack is linear so reverting #N..head restores the prior gate state.
- Static release rollback: redeploy the previous tagged static image/main commit; no schema/migration/token changes exist in the Actor stack (Worker D1 untouched throughout).
- Browser stack rollback does not affect the static release cut (separate Docker target).

## Post-merge CI expectations

After each retarget, the `verify.yml` lanes (Worker, core+transport, Actor, container) plus CodeQL rerun; the Actor-container lane takes ~15 min (Rust builds). Expect intermediate redness only at step 3 until the fold lands.
