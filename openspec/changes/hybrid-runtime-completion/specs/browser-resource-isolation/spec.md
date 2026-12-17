# Spec Delta

## Purpose

Contain browser initialization and execution in a verified cgroup v2 subtree.

## ADDED Requirements

### Requirement: Browser execution requires strict containment

The hybrid runtime SHALL require a delegated cgroup v2 root. It SHALL set and
read back memory.max, memory.swap.max and memory.oom.group before launching the
browser. It SHALL require cgroup.kill. The launcher SHALL join the cgroup before
it executes the browser. The runtime SHALL refuse startup if the probe fails.

#### Scenario: Isolation is unavailable

- **WHEN** the root is unavailable or its controls cannot be verified
- **THEN** hybrid startup fails and no browser is executed

#### Scenario: Memory is exhausted

- **WHEN** the browser exceeds its memory limit
- **THEN** the browser tree terminates, the service survives and the attempt
  reports a resource-limit failure

### Requirement: Teardown is confirmed

The adapter SHALL retain its concurrency slot until the owned cgroup is empty
and removed and the child has closed. It SHALL attempt cleanup on success,
timeout, cancellation, launch failure, protocol failure and crash. A cleanup
failure SHALL be reported and SHALL prevent further attempts in that process.
Cleanup SHALL affect only the cgroup created for that attempt.

#### Scenario: Another instance is running

- **WHEN** a new service probes its root
- **THEN** it leaves the other instance's cgroups and processes untouched

#### Scenario: Cleanup fails

- **WHEN** a cgroup cannot be removed or a child cannot be confirmed closed
- **THEN** the attempt reports TEARDOWN_FAILED and further attempts are denied

### Requirement: No silent downgrade

Environment configuration SHALL NOT enable RSS-only or process-group-only
execution. Hermetic unit tests MAY inject a process-group fixture directly.

#### Scenario: Strict delegation is unavailable

- **WHEN** the hybrid entrypoint cannot establish strict containment
- **THEN** it rejects startup
