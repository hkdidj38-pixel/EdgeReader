# Spec Delta

## Purpose

Two independently buildable runtime profiles — `runtime-static` (default, Node 24,
no browser code) and `runtime-hybrid` (Node 24 + Rust OxiBrowser) — with pinned
dependencies, locked Rust builds, non-root execution, and measured memory limits.

## ADDED Requirements

### Requirement: Two buildable runtime profiles exist

The Dockerfile SHALL provide two independently buildable profiles: `runtime-static`
as the default target and `runtime-hybrid` as an opt-in target that includes the Rust
bridge binary. Each SHALL build from its own stage chain so either can be built
alone.

#### Scenario: Default build produces the static profile

- **WHEN** `docker build` runs without a `--target` argument
- **THEN** the resulting image is the static profile with no browser binary

#### Scenario: Hybrid profile builds independently

- **WHEN** `docker build --target runtime-hybrid` runs
- **THEN** the build succeeds and the image contains the Node runtime plus the
  Rust bridge binary

### Requirement: Static profile excludes all browser material

The static profile image SHALL contain no browser code, no bridge binary, and no
browser-only system libraries (fontconfig etc. beyond what the Node runtime needs).
The static-release check SHALL continue to enforce this on every change.

#### Scenario: Static image has no bridge binary

- **WHEN** the static profile image is inspected
- **THEN** no `edgereader-browser` binary and no browser-only packages are present

#### Scenario: Static bundle has no hybrid references

- **WHEN** the static profile's built JS bundle is scanned
- **THEN** it contains no `EDGEREADER_BROWSER` gate references and no hybrid-router
  imports

### Requirement: Hybrid profile uses pinned and locked builds

The hybrid profile SHALL pin the Node.js 24 and Rust 1.96 base images by
digest. The Rust build SHALL use `--locked` against the committed `Cargo.lock`.
Scan the resulting image before hosted validation.

#### Scenario: Rust build is locked

- **WHEN** the hybrid image builds the bridge
- **THEN** cargo runs with `--locked` and fails if `Cargo.lock` would change

#### Scenario: Dependencies are pinned

- **WHEN** the hybrid image build resolves dependencies
- **THEN** base image digests and application lockfiles identify the inputs.
  Distribution packages are resolved during the build and scanned.

### Requirement: Both profiles run as non-root

Both runtime profiles SHALL run as a non-root user (`node`) and SHALL NOT require
root privileges at container runtime. The browser gate configuration SHALL be
provided through environment or mounted configuration, not by running as root.

#### Scenario: Static image runs as node

- **WHEN** the static profile container starts
- **THEN** the main process runs as the non-root `node` user

#### Scenario: Hybrid image runs as node

- **WHEN** the hybrid profile container starts
- **THEN** the main process runs as the non-root `node` user while still being able
  to execute the bridge binary

### Requirement: Hybrid memory limit is measured, not assumed

The documented memory limit for the hybrid profile SHALL be based on measured
consumption of the actual workload (Node + bridge) rather than assuming the static
256 MiB limit suffices. Measurements SHALL be recorded as evidence.

#### Scenario: Limit backed by measurement

- **WHEN** the hybrid profile memory policy is set or confirmed
- **THEN** measured peak consumption for the supported workload is recorded and the
  limit is derived from it

### Requirement: Hybrid Actor build selects the hybrid entrypoint

The hybrid Actor configuration SHALL use the explicit hybrid Dockerfile. CI
SHALL verify its default command and the static image's browser exclusion.

#### Scenario: Hybrid default command

- **WHEN** the hybrid Dockerfile is built without a target
- **THEN** its command starts `dist/main-hybrid.js` as a non-root user
