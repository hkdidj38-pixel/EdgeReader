# Spec Delta

## Purpose

cgroup v2 memory containment for browser processes so a browser memory explosion
cannot take down the Node.js service: enforced `memory.max`, process and descendant
cleanup across every termination path, fail-closed gating when strict isolation is
unavailable, and an explicitly-marked RSS-only mode reserved for experimental
fixture tests.

## ADDED Requirements

### Requirement: Browser execution requires enforced cgroup v2 memory containment

The hybrid browser adapter SHALL place every browser process in a dedicated cgroup
with an enforced `memory.max` limit before any page load begins. If strict isolation
cannot be established (cgroup v2 unavailable, limit not writable, containment setup
fails), the system SHALL refuse to enable hybrid execution — it SHALL NOT silently
downgrade to RSS-only monitoring in the supported path.

#### Scenario: Browser process is contained before navigation

- **WHEN** a browser attempt starts in the supported hybrid runtime
- **THEN** the browser process runs inside a cgroup with a non-default `memory.max`
  before any navigation request is issued

#### Scenario: Isolation unavailable fails closed

- **WHEN** cgroup v2 memory containment cannot be established on the host
- **THEN** the browser gate refuses to enable, the hybrid entrypoint rejects startup,
  and no browser process is spawned

### Requirement: Memory exhaustion of the browser does not take down the Node service

When a browser process exhausts its cgroup `memory.max`, the system SHALL terminate
only the browser process tree, release the per-attempt cgroup, report a structured
per-URL result (`RESOURCE_LIMIT` or equivalent), and keep the Node.js service alive.

#### Scenario: Browser OOM is isolated

- **WHEN** a browser page allocates beyond its `memory.max`
- **THEN** the browser process tree is killed by the kernel or adapter, the cgroup is
  cleaned up, the URL result reports the resource-limit outcome, and the Node.js
  service continues serving subsequent requests

### Requirement: Browser process tree is cleaned up on every termination path

The adapter SHALL terminate and reap the entire browser process group on normal
completion, timeout, caller cancellation (abort), and crash, and SHALL remove the
per-attempt cgroup after each path. No orphaned browser processes or cgroup
directories may remain after an attempt finishes.

#### Scenario: Timeout kills descendants

- **WHEN** a browser attempt exceeds its deadline
- **THEN** the whole process group is SIGKILLed, descendants are reaped, and the
  per-attempt cgroup is removed

#### Scenario: Cancellation kills descendants

- **WHEN** the caller aborts an in-flight browser attempt
- **THEN** the whole process group is terminated, descendants are reaped, and the
  per-attempt cgroup is removed

#### Scenario: Crash cleanup

- **WHEN** the browser process crashes or exits unexpectedly mid-attempt
- **THEN** remaining descendants are killed, the cgroup is removed, and the attempt
  resolves with a structured failure result

#### Scenario: Normal exit cleanup

- **WHEN** a browser attempt completes successfully
- **THEN** the process group is reaped and the per-attempt cgroup is removed before
  the result is returned

### Requirement: RSS-only execution is restricted to experimental fixture tests

RSS-only monitoring (no cgroup `memory.max`) SHALL be available only when explicitly
configured for experimental fixture tests. The supported hybrid runtime SHALL never
enable RSS-only mode implicitly or as a fallback when containment is unavailable.

#### Scenario: Fixture test opts into RSS-only

- **WHEN** an experimental fixture test explicitly sets the RSS-only environment gate
  and the experimental marker
- **THEN** the adapter runs with RSS monitoring only, and the mode is recorded as
  experimental/non-production

#### Scenario: Supported runtime never downgrades

- **WHEN** the supported hybrid runtime cannot establish cgroup containment
- **THEN** hybrid execution stays disabled rather than falling back to RSS-only
