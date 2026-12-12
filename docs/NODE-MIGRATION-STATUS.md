# Node migration: work in progress

This branch combines the security follow-up with the current main branch and is not ready to merge or publish.

Implemented so far: Node test harness using in-memory SQLite; removal of the old database adapter, runtime entry and migration files; Node server and static batch routing; startup invalidation of local authorization tokens; conservative server authentication; local SQLite and single-instance boundary documentation. The 300 root tests pass under Node. Server startup must use exactly one active instance and snapshot data is not guaranteed to survive replacement.

Remaining before release:

- Active runtime source and configuration references were cleaned. The repository-wide reference check still finds historical instructions and audit records, retained vendored browser code, and installed or generated files. The older AGENT.md remains an outdated specification and must be reconciled before release.
- Independently review the security-sensitive merge and test the actual hosted platform authentication, request routing and standby lifecycle. Do not remove application API-key authentication based on unverified platform assumptions.
- Existing browser-security tests require a Rust bridge that is unavailable in this environment. These tests were not deleted; they skip without that binary. The Actor entrypoint accepts only static mode. Complete their verification or formally resolve their scope without dropping security coverage.
- Reconcile legacy browser/KV helper code and documentation with the static-only target and verify all CI/container checks. The old browser integration was inherited with the security branch and is not activated by the Actor entrypoint.
- Do not publish or enable pay-per-event charging until pricing and hosted behavior have been established. No billing has been implemented or validated.
