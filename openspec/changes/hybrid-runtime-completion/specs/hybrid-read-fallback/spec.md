# Spec Delta

## Purpose

Static-first browser fallback in the shared document pipeline used by REST `/v1/open`
and MCP `edge_open`: the browser is consulted only after a successful static
extraction that reports `LOW_CONFIDENCE`, never after a security denial, and the
static result is returned when browser execution fails — with existing REST/MCP
contracts, authentication, rate limits, and snapshot rules preserved.

## ADDED Requirements

### Requirement: Static extraction runs first and the browser only after LOW_CONFIDENCE

The shared read pipeline SHALL always perform the static fetch-and-extract first.
The browser SHALL be started only when the static extraction succeeded (HTTP success,
no security denial) and the result carries the `LOW_CONFIDENCE` limitation. When the
static extraction succeeds without `LOW_CONFIDENCE`, the browser SHALL NOT be started.

#### Scenario: Confident static result skips the browser

- **WHEN** static extraction succeeds and the result has no `LOW_CONFIDENCE`
  limitation
- **THEN** the static result is returned and no browser process is started

#### Scenario: LOW_CONFIDENCE static result escalates to the browser

- **WHEN** static extraction succeeds but the result carries `LOW_CONFIDENCE`
- **THEN** the browser fallback runs for that URL and its result replaces the static
  result when it is of higher confidence

### Requirement: Security denials never escalate to the browser

When the static path fails for a security reason (SSRF/destination policy, robots
denial, egress policy, single-label host rejection, rate limit), the pipeline SHALL
return that denial result unchanged and SHALL NOT start the browser.

#### Scenario: Robots denial is not escalated

- **WHEN** the static fetch is denied by robots policy
- **THEN** the denial result is returned as-is and no browser process is started

#### Scenario: SSRF denial is not escalated

- **WHEN** the static fetch is denied by destination/SSRF policy
- **THEN** the denial result is returned as-is and no browser process is started

### Requirement: Browser failure returns the static result

If the browser fallback fails (binary missing, bridge error, timeout, resource
limit), the pipeline SHALL return the static extraction result with its original
limitations rather than failing the request. The fallback SHALL be best-effort and
MUST NOT change the response contract.

#### Scenario: Bridge error falls back to static

- **WHEN** the browser fallback throws or times out after a LOW_CONFIDENCE static
  result
- **THEN** the caller receives the static result with its `LOW_CONFIDENCE`
  limitation intact

### Requirement: Fallback preserves authentication, rate limits, and snapshot rules

The browser fallback SHALL run inside the same request lifecycle as the static path:
authentication, per-principal rate limiting, snapshot ownership, snapshot expiration,
and action authorization rules apply unchanged. No new snapshot store or token path
is introduced by the fallback.

#### Scenario: Rate limits apply to fallback requests

- **WHEN** a request triggers the browser fallback
- **THEN** it consumes the same principal rate-limit budget as any other read

#### Scenario: Fallback snapshot is owned and expires like any other

- **WHEN** a browser-fallback result is persisted as a snapshot
- **THEN** ownership, TTL, and authorization behavior match the static path exactly

### Requirement: REST and MCP contracts are preserved

The request and response shapes of REST `/v1/open` and MCP `edge_open` SHALL be
unchanged by the fallback: same fields, same status codes, same snapshot schema.

#### Scenario: /v1/open response shape unchanged

- **WHEN** a `/v1/open` request completes with and without the fallback active
- **THEN** the response body schema is identical in both cases

#### Scenario: edge_open response shape unchanged

- **WHEN** an MCP `edge_open` call completes with and without the fallback active
- **THEN** the tool result payload schema is identical in both cases

### Requirement: Capability reporting reflects actual hybrid availability

`/v1/capabilities` SHALL report hybrid availability accurately: whether a browser
fallback would actually be available in this process (gate enabled, isolation
established), not merely whether environment variables are present. The static-only
deployment SHALL report hybrid as unavailable.

#### Scenario: Static deployment reports hybrid unavailable

- **WHEN** the process runs without an enabled, valid browser gate
- **THEN** `/v1/capabilities` reports hybrid/browser fallback as unavailable

#### Scenario: Hybrid-enabled deployment reports hybrid available

- **WHEN** the process runs with an enabled, valid browser gate and established
  isolation
- **THEN** `/v1/capabilities` reports hybrid as available
