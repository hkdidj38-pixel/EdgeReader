# Spec: Browser subprocess lifecycle and cleanup

## ADDED Requirements

### Requirement: Deterministic shutdown

Every browser attempt SHALL terminate within a bounded time via SIGTERM then SIGKILL, with cgroup.kill as a backstop. The cgroup is always destroyed after the attempt.

#### Scenario: Browser attempt terminates within bounded time
- **WHEN** a browser attempt completes successfully
- **THEN** the subprocess exits within the configured timeout
- **THEN** the cgroup is destroyed and removed
- **THEN** no processes from the attempt remain alive

#### Scenario: Timeout triggers SIGTERM then SIGKILL
- **WHEN** a browser attempt exceeds the configured timeout
- **THEN** SIGTERM is sent, then SIGKILL after a bounded grace period
- **THEN** cgroup.kill is invoked as a backstop
- **THEN** all descendant processes are terminated

### Requirement: No orphan processes

Zero orphan processes SHALL remain after every termination path (success, timeout, cancellation, crash).

#### Scenario: Zero orphan processes after every termination path
- **WHEN** a browser attempt ends (success, timeout, cancellation, or crash)
- **THEN** no descendant processes remain alive
- **THEN** no processes are reparented to init (PID 1 in the host namespace)
- **THEN** the attempt cgroup shows `populated 0` in cgroup.events

### Requirement: No file descriptor leakage

The number of open file descriptors SHALL remain stable across sequential browser attempts; no FD from a previous attempt leaks into the next.

#### Scenario: FD count is stable across sequential attempts
- **WHEN** multiple browser attempts run sequentially
- **THEN** the number of open file descriptors in the parent process does not grow
- **THEN** /proc/<pid>/fd shows no leaked descriptors from previous attempts

### Requirement: Zombie process reaping

The parent process SHALL reap all child processes promptly; no zombie processes SHALL accumulate.

#### Scenario: No zombie accumulation
- **WHEN** child processes exit
- **THEN** the parent reaps them promptly
- **THEN** no zombie (state Z) processes accumulate in the process table

### Requirement: Crash cleanup under hostile IPC

If the bridge crashes due to hostile IPC, teardown SHALL still execute. If teardown fails, containmentHealthy SHALL be set to false and all future attempts return TEARDOWN_FAILED.

#### Scenario: Bridge crash still triggers teardown
- **WHEN** the bridge receives hostile IPC (malformed JSON, oversized payload, cycle-inducing object) that causes it to crash
- **THEN** the adapter detects the crash and initiates teardown
- **THEN** if teardown fails, containmentHealthy is set to false and all future attempts return TEARDOWN_FAILED
- **THEN** no silent fail-open occurs
