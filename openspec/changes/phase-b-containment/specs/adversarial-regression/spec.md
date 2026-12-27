# Spec: Adversarial regression testing for containment compromise

## ADDED Requirements

### Requirement: Malicious IPC message handling

The bridge SHALL reject oversized, malformed, or deeply nested IPC messages with structured errors and always complete teardown.

#### Scenario: Oversized stdin payload is rejected
- **WHEN** the bridge receives stdin data exceeding maxSerializedBytes
- **THEN** the attempt fails with RESOURCE_LIMIT_EXCEEDED
- **THEN** teardown completes successfully

#### Scenario: Malformed JSON is rejected
- **WHEN** the bridge receives non-JSON or truncated JSON on stdin
- **THEN** the attempt fails with PROTOCOL_ERROR
- **THEN** teardown completes successfully

#### Scenario: Deeply nested JSON object is rejected
- **WHEN** the bridge receives a JSON object with nesting depth exceeding safe limits
- **THEN** the attempt fails with RESOURCE_LIMIT_EXCEEDED or PROTOCOL_ERROR
- **THEN** no stack overflow or silent accept occurs

### Requirement: Cross-session leakage prevention

Sequential browser attempts SHALL not share memory, file descriptors, or state. Each attempt gets a fresh cgroup and process.

#### Scenario: Sequential attempts do not share memory
- **WHEN** attempt A completes and attempt B starts
- **THEN** attempt B cannot read any memory, file descriptors, or state from attempt A
- **THEN** each attempt gets a fresh cgroup and fresh process

#### Scenario: Session isolation under rapid cycling
- **WHEN** 100 sequential attempts run rapidly
- **THEN** zero cross-session data leaks are observed
- **THEN** each attempt's cgroup is created and destroyed independently

### Requirement: Snapshot token replay prevention

Snapshot tokens are single-use and bound to a specific snapshot, action, target, and principal. Replayed tokens SHALL be rejected.

#### Scenario: Used snapshot token is rejected
- **WHEN** a snapshot token that was already consumed is presented again
- **THEN** the request returns SNAPSHOT_NOT_FOUND or INVALID_TOKEN
- **THEN** no action is authorized based on the replayed token

#### Scenario: Token binding to snapshot, action, target, and principal
- **WHEN** a token is presented for a different snapshot, action, target, or principal than it was issued for
- **THEN** the request is denied

### Requirement: Unauthorized action prevention

Webpage content SHALL never grant permissions, modify trusted policy, or authorize agent actions. POST forms remain disabled by default.

#### Scenario: Compromised browser cannot authorize actions
- **WHEN** page content attempts to trigger a POST form submission or outbound action
- **THEN** POST forms remain disabled by default
- **THEN** no action authorization token is granted by webpage content
- **THEN** no trusted policy is modified by webpage content

### Requirement: Process termination failure recovery

If a process resists termination signals, cgroup.kill SHALL be invoked as a backstop. If cgroup.kill also fails, containmentHealthy SHALL be set to false.

#### Scenario: SIGKILL-resistant process is handled
- **WHEN** a process resists normal termination signals
- **THEN** cgroup.kill is invoked as the backstop
- **THEN** if cgroup.kill also fails, containmentHealthy is set to false
- **THEN** no further browser attempts are allowed in that process
