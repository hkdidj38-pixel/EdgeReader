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

### Requirement: Experimental hosted-container profile is explicit

The hybrid runtime SHALL accept the experimental `hosted-container` profile
only when the operator sets `EDGEREADER_BROWSER_ISOLATION=hosted-container`.
It SHALL NOT select this profile automatically and SHALL NOT use it as a
fallback when strict cgroup isolation is unavailable. In this profile it SHALL
NOT create, write or remove any cgroup file. It SHALL require an outer
container memory limit of at least 512 MiB (detected read-only or declared by
the operator), inherited no-new-privileges, capability and file-descriptor
hardening, bounded confirmed process-group teardown and the strict network
policy. Startup telemetry SHALL report the profile as experimental and a
declaration separately from a detected limit.

#### Scenario: Operator selects the experimental profile

- **WHEN** the operator sets `EDGEREADER_BROWSER_ISOLATION=hosted-container`
  with a valid allowlist, executable and outer memory limit
- **THEN** startup verifies the hardened launcher and bounded teardown without
  cgroup delegation and the profile is reported as experimental

#### Scenario: Cgroup delegation is unavailable and the profile is not selected

- **WHEN** the operator does not select the experimental profile and strict
  cgroup containment cannot be established
- **THEN** hybrid startup fails closed

#### Scenario: Hosted cleanup cannot be confirmed

- **WHEN** the process group cannot be confirmed gone
- **THEN** the attempt reports TEARDOWN_FAILED and further attempts are denied

### Requirement: Hosted-container limits are documented

The profile is not equivalent to strict containment. It provides no
independent kernel isolation: there is no `memory.max`, `pids.max` or
`cgroup.kill`, no network namespace, no seccomp filter and no filesystem
rules. A process group does not confine descendants that leave it (for example
through `setsid`), and a browser that exhausts memory is handled by the outer
container OOM killer, which may terminate the Node service or the entire
Actor. The best-effort RSS/VmHWM monitor cannot bound a burst allocation.

#### Scenario: Limits are reviewed

- **WHEN** an operator considers the experimental profile
- **THEN** BOUNDARIES.md, SECURITY.md and docs/engineering/HOSTED-CONTAINER-MEMORY.md
  state the process-group escape, outer-container OOM and missing independent
  kernel isolation

### Requirement: No silent downgrade

Environment configuration SHALL NOT enable RSS-only execution and SHALL NOT
automatically select the experimental hosted-container profile. Hermetic unit
tests MAY inject a process-group fixture directly. The hosted-container profile
is available only by the exact explicit operator selection above and is never
a fallback.

#### Scenario: Strict delegation is unavailable

- **WHEN** the hybrid entrypoint cannot establish strict containment and the
  operator did not explicitly select the experimental hosted-container profile
- **THEN** it rejects startup
