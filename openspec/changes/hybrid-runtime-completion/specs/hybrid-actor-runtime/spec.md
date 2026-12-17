# Spec Delta

## Purpose

The supported hybrid Actor entrypoint: an explicit execution profile that runs
`runHybridBatch` sequentially against the Dataset with startup validation of browser
configuration, while the static entrypoint and its contract remain unchanged.

## ADDED Requirements

### Requirement: Dedicated hybrid entrypoint runs runHybridBatch

A dedicated hybrid Actor entrypoint SHALL exist that executes `runHybridBatch` in
sequence mode (one URL at a time, Dataset output). The existing static entrypoint
SHALL remain unchanged and SHALL NOT start the browser under any configuration.

#### Scenario: Hybrid entrypoint executes the batch

- **WHEN** the hybrid profile entrypoint receives an input containing URLs
- **THEN** each URL is processed sequentially through the hybrid router and exactly
  one structured result is pushed to the Dataset per input URL

#### Scenario: Static entrypoint unchanged

- **WHEN** the static profile entrypoint runs
- **THEN** it behaves exactly as before this change (static-only, no browser code
  path reachable)

### Requirement: Browser configuration is validated at startup and invalid hybrid configuration is rejected

The hybrid entrypoint SHALL validate browser configuration (gate enabled, isolation
mode valid, explicit host allowlist configured, binary present when required) at startup,
before processing any URL. Invalid hybrid configuration SHALL cause startup rejection
with a clear error; the runtime SHALL NOT proceed with a partially-valid browser
configuration or silently disable the browser mid-batch.

#### Scenario: Valid configuration starts

- **WHEN** hybrid configuration passes all startup checks
- **THEN** the entrypoint starts and processes the batch

#### Scenario: Invalid configuration rejects startup

- **WHEN** hybrid configuration is invalid (e.g. gate enabled without any destination
  policy, strict isolation unavailable, or required binary missing)
- **THEN** the entrypoint fails startup with an explicit configuration error before
  any URL is processed

### Requirement: Execution profiles are explicit and mutually exclusive

The system SHALL support explicit static and hybrid execution profiles. The static
profile never starts the browser; the hybrid profile requires a valid, enabled
browser gate. Input `mode` remains an explicit choice, and the static input schema
continues to expose only the static value so the static release contract is preserved.

#### Scenario: Static profile never reaches the browser

- **WHEN** an Actor instance runs under the static profile
- **THEN** no browser process is spawned regardless of browser environment variables

#### Scenario: Hybrid profile requires the gate

- **WHEN** an Actor instance runs under the hybrid profile with the browser gate
  disabled
- **THEN** startup is rejected as invalid hybrid configuration

### Requirement: One structured result per input URL

Hybrid batch execution SHALL return exactly one structured result per input URL —
success (`ok`), no-content (`no-content`), or a structured error — and SHALL NOT
abort the whole batch because one URL failed.

#### Scenario: Mixed outcomes produce one result each

- **WHEN** a batch of N URLs includes successes and failures
- **THEN** exactly N results are written to the Dataset, each with a per-URL status

#### Scenario: Single URL failure does not abort the batch

- **WHEN** one URL in the batch fails hard (navigation error, resource limit, policy
  denial)
- **THEN** the remaining URLs are still processed and the batch completes
