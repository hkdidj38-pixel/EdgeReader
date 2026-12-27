# Durable runtime state

## ADDED Requirements

### Requirement: Persistence guarantees match deployment topology

Snapshot and authorization state SHALL have explicit atomicity, expiry, ownership, recovery, restart, and instance-continuity guarantees. Instance-local SQLite SHALL not be represented as durable or shared across replicas. A durable/shared backend SHALL be introduced only when deployment evidence requires it and after documented comparison of platform-native durable storage, PostgreSQL, and the existing local store.

#### Scenario: Restart or instance replacement

- **WHEN** the runtime restarts or a request reaches a different supported instance
- **THEN** documented behavior is observed: state either remains available with correct owner/expiry semantics or fails safely without cross-tenant disclosure

#### Scenario: Snapshot authorization bypass

- **WHEN** another principal, expired token, or replayed single-use authorization attempts to access a snapshot/action
- **THEN** access is denied atomically and no snapshot contents are disclosed

### Requirement: Distributed quota claims require shared enforcement

Rate limits and dynamic concurrency quotas SHALL be described as process-local unless shared enforcement is deployed and tested. Multi-instance production claims SHALL require atomic shared quotas or an explicitly bounded platform topology.

#### Scenario: Concurrent requests across instances

- **WHEN** multiple instances concurrently consume a tenant quota
- **THEN** observed aggregate use does not exceed the documented shared limit, or the deployment is explicitly restricted to a topology where local enforcement is sufficient
