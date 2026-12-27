# Unified rendering contract

## ADDED Requirements

### Requirement: REST, MCP, and Batch use one rendering contract

REST, MCP, and Batch Actor SHALL share one validated rendering request and result contract. Supported modes SHALL be `static`, `auto`, and `dynamic`; the default SHALL preserve existing clients' behavior and remain static-first. The request SHALL support bounded `timeoutMs` (default 10000) and `waitUntil` values for DOM content loaded, DOM stability, bounded network idle, and safely implemented selector readiness. An absolute deadline SHALL bound all readiness strategies.

#### Scenario: Static mode

- **WHEN** a caller requests `render: "static"`
- **THEN** JavaScript is never executed and static extraction returns without starting a browser process

#### Scenario: Auto mode

- **WHEN** a caller requests `render: "auto"`
- **THEN** static extraction runs first and dynamic escalation occurs only for an explicit documented confidence/failure condition and after all server-side policy gates pass

#### Scenario: Dynamic request denied by policy or feature gate

- **WHEN** a caller requests `render: "dynamic"` without an enabled operator gate or for a denied destination
- **THEN** the request is rejected with a structured error; it does not silently bypass policy or claim successful rendering

### Requirement: Rendering output is normalized by the shared core

Dynamic HTML SHALL pass through the existing shared sanitization, extraction, markdown, metadata, and action-map pipeline. REST, MCP, and Batch SHALL return consistent markdown, metadata, action maps, requested/final URL, selected rendering mode, execution status, confidence, fallback status, structured errors, and safe metrics. Page-derived output remains explicitly untrusted.

#### Scenario: Dynamic serialization fails

- **WHEN** JavaScript execution, readiness, or DOM serialization fails
- **THEN** status is not success; `auto` may preserve a prior valid static result with explicit fallback metadata, while explicit `dynamic` returns a structured failure

#### Scenario: Static fallback retained

- **WHEN** static extraction is valid but automatic dynamic escalation fails or does not improve confidence
- **THEN** the static result is returned with explicit attempted/succeeded/source/error metadata and never represented as a successful dynamic result

### Requirement: Backward compatibility is verified

Legacy REST/MCP fields, batch inputs, stored snapshots, and extraction behavior SHALL remain compatible through additive schema/storage changes and a documented deprecation policy. Any old hybrid mode SHALL map explicitly to the shared contract during migration.

#### Scenario: Legacy client

- **WHEN** a client omits new rendering fields and uses a previously valid request
- **THEN** it receives the documented legacy-compatible behavior and existing security/authentication/ownership checks remain in effect
