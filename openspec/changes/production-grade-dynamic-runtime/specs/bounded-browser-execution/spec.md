# Bounded browser execution

## ADDED Requirements

### Requirement: Hostile JavaScript runs under hard limits

Every dynamic attempt SHALL have a 10-second default deadline and hard OS/runtime caps for CPU, memory, JavaScript execution, DOM/mutations, timers/tasks, network, output, and concurrency. Proposed ceilings are 512 MiB dynamic and 256 MiB static pending benchmarks. Required limits SHALL be verified in the hosted runtime.

#### Scenario: CPU, heap, DOM, or task exhaustion

- **WHEN** controlled hostile code exceeds any configured resource cap
- **THEN** the worker is stopped within bounded time, resources are reclaimed, and a structured non-success result is returned

#### Scenario: Unsupported hard limit

- **WHEN** the runtime cannot prove enforcement for a required resource
- **THEN** the affected dynamic profile fails closed instead of relying on a comment, requested timeout, or post-hoc memory sample

### Requirement: Process lifecycle is deterministic and isolated

The supervisor SHALL start each attempt with a minimal environment and no secrets; cap concurrency and backpressure; propagate cancellation; kill the entire descendant tree/cgroup on success, error, timeout, cancellation, crash, and shutdown; reap/confirm process exit; and keep the slot occupied until cleanup is verified. Any cleanup failure SHALL latch dynamic execution off for the process and produce a non-success result.

#### Scenario: Descendant survives bridge exit

- **WHEN** the bridge exits while a child/descendant remains alive or retains a pipe
- **THEN** the full isolated group is killed and confirmed empty before another attempt is admitted

#### Scenario: Cancellation races with completion

- **WHEN** cancellation arrives during browser work or teardown
- **THEN** one terminal result is emitted, cleanup is awaited within a hard bound, and there is no orphan process or duplicated result

### Requirement: Safe operational telemetry is available

The runtime SHALL expose structured correlation, mode, status/error class, safe duration/resource counters, policy rejection, timeout, cleanup, queue/backpressure, and kill-switch metrics without logging credentials, tokens, or page contents by default. It SHALL implement health/readiness distinction, graceful shutdown, bounded scheduling, circuit-breaking, and a tested emergency dynamic-rendering kill switch.

#### Scenario: Sensitive page or credential value

- **WHEN** logs/metrics are emitted for a request containing a test canary credential and sensitive page content
- **THEN** neither value is present in default logs or metric labels
