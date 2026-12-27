# Spec: OS-level browser containment

## ADDED Requirements

### Requirement: Seccomp syscall filtering

The bridge process SHALL load a seccomp BPF filter that permits only the minimum syscalls required by the OxiBrowser bridge. All other syscalls are blocked at the kernel level.

#### Scenario: Bridge process loads seccomp profile
- **WHEN** the browser bridge is spawned with the seccomp filter
- **THEN** the process starts successfully and the seccomp mode is "filter" (checked via /proc/self/status)
- **THEN** any non-whitelisted syscall attempt is blocked

#### Scenario: Non-whitelisted syscall is blocked
- **WHEN** the bridge attempts a syscall outside the whitelist (e.g., ptrace, module loading)
- **THEN** the syscall returns EPERM or the process is terminated
- **THEN** no host process can be traced or manipulated

### Requirement: Linux capability minimization

The bridge process SHALL drop all Linux capabilities and add none back, running with an empty effective capability set.

#### Scenario: Bridge runs with zero capabilities
- **WHEN** the bridge process starts
- **THEN** the effective capability set is empty (checked via /proc/self/status CapEff)
- **THEN** no capability can be gained during execution

### Requirement: no-new-privileges

The bridge process SHALL set the no-new-privileges bit before execve to prevent setuid/setgid privilege escalation.

#### Scenario: no_new_privs is set
- **WHEN** the bridge process starts
- **THEN** /proc/self/status shows NoNewPrivs: 1
- **THEN** setuid/setgid binaries cannot escalate privileges

### Requirement: Process namespace isolation

The bridge process SHALL run in its own PID namespace (CLONE_NEWPID) so it cannot signal or see host processes.

#### Scenario: Bridge runs in its own PID namespace
- **WHEN** the bridge process starts with CLONE_NEWPID
- **THEN** the bridge sees itself as PID 1 inside the namespace
- **THEN** the bridge cannot signal processes outside the namespace

### Requirement: PID limits

Process creation by the bridge SHALL be bounded by cgroup v2 PidsMax to prevent fork bombs.

#### Scenario: Process creation is bounded
- **WHEN** cgroup PidsMax is set
- **THEN** the bridge cannot create more processes than PidsMax
- **THEN** excess fork() calls fail with EAGAIN

### Requirement: File descriptor limits

The bridge process SHALL have RLIMIT_NOFILE set to bound open file descriptors and prevent FD exhaustion attacks.

#### Scenario: FD count is bounded
- **WHEN** RLIMIT_NOFILE is set
- **THEN** the bridge cannot open more file descriptors than the limit
- **THEN** excess open() calls fail with EMFILE

### Requirement: Minimal environment inheritance

The bridge process SHALL inherit only the PATH environment variable; no secrets (API keys, server secrets, tokens) are passed.

#### Scenario: Environment contains only PATH
- **WHEN** the bridge process starts
- **THEN** the environment variables are exactly {PATH} (verified via /proc/self/environ)
- **THEN** no secrets (API keys, server secrets, tokens) are inherited

### Requirement: Read-only rootfs compatibility

The bridge SHALL be able to run with a read-only root filesystem, writing only to /tmp and cgroup paths.

#### Scenario: Bridge can run with read-only rootfs
- **WHEN** the root filesystem is mounted read-only
- **THEN** the bridge starts successfully (writes only to /tmp and cgroup paths)
- **THEN** no write attempts to the rootfs succeed
