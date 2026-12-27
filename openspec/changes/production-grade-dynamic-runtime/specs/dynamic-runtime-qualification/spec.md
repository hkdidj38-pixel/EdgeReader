# Dynamic runtime qualification

## ADDED Requirements

### Requirement: Security and compatibility gates are automated

CI SHALL run the repository-supported Node lint/typecheck/build/unit/security tests; Apify tests; Rust fmt/Clippy/unit/integration tests; controlled compatibility fixtures; dependency vulnerability/supply-chain scans; and container build/security checks. No failing assertion may be weakened or suppressed to obtain a pass. A reproducible critical network-containment failure blocks promotion.

#### Scenario: Critical containment regression

- **WHEN** an adversarial test reaches a blocked/private/metadata destination or bypasses the mandatory request policy
- **THEN** CI fails, dynamic release is blocked, and the test remains reproducible without contacting unrelated third-party infrastructure

### Requirement: Hosted qualification is distinct from local and CI evidence

Hosted qualification SHALL run in the actual target deployment and verify startup, binary compatibility, CPU/memory/network boundaries, process isolation/cleanup, persistence, auth, quotas, cancellation, restart recovery, concurrency, secrets, health/readiness, rollback, and kill-switch behavior. Local, unit, container-CI, or proposed evidence alone SHALL NOT satisfy hosted qualification.

#### Scenario: Host or authorization capability is unavailable

- **WHEN** required hosted credentials, platform permissions, containment capability, or explicit spending authorization is unavailable
- **THEN** the affected gate is BLOCKED with the precise blocker and dynamic production remains disabled

### Requirement: Benchmarks include failures and identify the environment

Static and dynamic benchmarks SHALL report cold/warm p50, p95, p99, memory, CPU, transfer, end-to-end latency, success/timeout/failure classes, cleanup, and cost per successful extraction. Failed attempts/timeouts SHALL remain in reliability denominators. Reports SHALL record hardware, container/runtime configuration, dependency revisions, fixtures, and methodology. The 10,000-request soak requires resource availability and explicit authorization for paid infrastructure.

#### Scenario: Performance result is published

- **WHEN** a benchmark run completes
- **THEN** every requested distribution is derived from retained raw samples and failed requests are included in the reliability report; proposed targets are not reported as achieved without data

### Requirement: Promotion is staged and reversible

Dynamic availability SHALL progress only through internal fixtures, explicitly allowlisted destinations, authorized private beta, limited production traffic, and broader availability after all mandatory gates and owner approval. Static-only remains the default and rollback target. The release SHALL document SLOs, alert thresholds, operator procedures, and tested rollback.

#### Scenario: Gate failure during rollout

- **WHEN** a mandatory gate fails or security policy is uncertain
- **THEN** dynamic traffic is stopped by the kill switch, static extraction remains available, and the failure does not silently downgrade a security control
