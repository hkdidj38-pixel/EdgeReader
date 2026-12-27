# Spec: Independent network egress enforcement

## ADDED Requirements

### Requirement: Network namespace isolation

The bridge process SHALL run in its own network namespace with dedicated interfaces and routing, isolated from the host network.

#### Scenario: Bridge runs in its own network namespace
- **WHEN** the bridge process is placed in a dedicated network namespace
- **THEN** the bridge has its own network interfaces and routing table
- **THEN** the bridge cannot see or reach host network interfaces directly

### Requirement: Proxy as sole egress gateway

All outbound traffic from the bridge SHALL pass through the mediated proxy on loopback; no direct external routes exist from the bridge namespace.

#### Scenario: All outbound traffic passes through the proxy
- **WHEN** the bridge attempts any outbound connection
- **THEN** the connection must go through the mediated proxy on loopback
- **THEN** no direct route to external networks exists from the bridge namespace

### Requirement: OS-level egress filtering

iptables/nftables rules SHALL drop any outbound packet from the bridge namespace that is not destined for the mediated proxy or an explicitly authorized destination.

#### Scenario: iptables/nftables drops unauthorized outbound packets
- **WHEN** a compromised bridge attempts to connect to a private IP (10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, fc00::/7, fe80::/10) directly
- **THEN** the OS drops the packets before they leave the bridge namespace
- **THEN** no connection is established to the unauthorized destination

#### Scenario: Direct socket creation outside the proxy is blocked
- **WHEN** the bridge attempts to create a raw socket or connect to any IP other than the proxy
- **THEN** the connection is refused or dropped at the OS level
- **THEN** the app-level proxy remains the sole connection point

### Requirement: Connection-time IP pinning at OS level

The OS-level egress filter SHALL enforce the same IP classification as the app-level proxy, providing defense-in-depth.

#### Scenario: OS enforces the same IP classification as the app-level proxy
- **WHEN** the bridge attempts to connect to an IP that the app-level classifier marks as blocked
- **THEN** the OS-level egress filter also drops the connection
- **THEN** defense-in-depth: both app and OS enforce the same policy
