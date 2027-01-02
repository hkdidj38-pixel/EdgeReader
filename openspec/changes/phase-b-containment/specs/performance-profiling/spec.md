# Spec: Reproducible performance profiling

## ADDED Requirements

### Requirement: Cold-start latency measurement

The first browser start in a process SHALL be measured from process spawn to first response and compared against the baseline.

#### Scenario: First browser start is measured
- **WHEN** the bridge binary is executed for the first time in a process
- **THEN** cold-start latency is measured from process spawn to first response
- **THEN** the result is recorded and compared against the baseline

### Requirement: Warm-start latency measurement

Subsequent browser starts SHALL be measured for warm-start latency and compared against the baseline.

#### Scenario: Subsequent browser starts are measured
- **WHEN** the bridge binary is executed after a warm start
- **THEN** warm-start latency is measured
- **THEN** the result is recorded and compared against the baseline

### Requirement: p50/p95/p99 rendering latency

Latency distribution across 100 browser rendering attempts SHALL be measured and all values SHALL be below the configured timeout.

#### Scenario: Latency distribution is measured
- **WHEN** 100 browser rendering attempts are executed
- **THEN** p50, p95, and p99 latency are computed
- **THEN** all values are below the configured timeout

### Requirement: Peak RSS measurement

Peak RSS during browser rendering SHALL stay below 256 MiB (cgroup memory.max) and return to baseline after each attempt.

#### Scenario: Memory usage is bounded
- **WHEN** browser rendering attempts run under cgroup memory.max
- **THEN** peak RSS is measured and stays below 256 MiB
- **THEN** cgroup memory.current returns to baseline after each attempt

### Requirement: CPU consumption measurement

CPU consumption per browser attempt SHALL be measured and no single attempt SHALL saturate the CPU.

#### Scenario: CPU usage is bounded
- **WHEN** browser rendering attempts execute
- **THEN** CPU consumption is measured as percentage of a single core
- **THEN** no single attempt saturates the CPU

### Requirement: Binary and container image size

The bridge binary size and hybrid container image compressed size SHALL be recorded.

#### Scenario: Artifact sizes are documented
- **WHEN** the bridge binary is built
- **THEN** its size in bytes is recorded
- **WHEN** the hybrid container image is built
- **THEN** its compressed size is recorded

### Requirement: Throughput measurement

Sequential browser attempt throughput (attempts per second) SHALL be measured and documented.

#### Scenario: Attempts per second is measured
- **WHEN** sequential browser attempts are executed
- **THEN** throughput (attempts per second) is measured
- **THEN** the result is documented for comparison

### Requirement: Timeout frequency

The number of TIMEOUT outcomes across 1000 mixed normal and hostile attempts SHALL be counted and documented.

#### Scenario: Timeout rate is tracked
- **WHEN** 1000 mixed normal and hostile attempts are executed
- **THEN** the number of TIMEOUT outcomes is counted
- **THEN** the timeout frequency is documented

### Requirement: Orphan process count

After the performance benchmark suite completes, zero orphan browser processes SHALL remain and all benchmark cgroups SHALL be destroyed.

#### Scenario: Zero orphan processes after benchmarks
- **WHEN** the performance benchmark suite completes
- **THEN** zero orphan browser processes remain
- **THEN** all cgroups from benchmark attempts are destroyed

### Requirement: No security degradation for performance

All security controls (seccomp, capabilities, namespaces, cgroup, network mediation) SHALL remain active during benchmarks; no benchmark SHALL disable or weaken any security control.

#### Scenario: All security controls remain enabled during benchmarks
- **WHEN** performance benchmarks execute
- **THEN** seccomp, capabilities, namespaces, cgroup, and network mediation are all active
- **THEN** no benchmark disables or weakens any security control
